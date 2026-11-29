import { sha256Hex } from '../../pipeline';
import { databaseUrl, withClient } from '../../db';
import { writeStdout } from '../../run-line';
import {
  bankConfirmation,
  commitBankProducts,
  confirmedProductIds,
  previousBankProducts,
} from '../../postgres/bank-products';
import {
  downloadRawSnapshot,
  finishJob,
  saveInstitutionSnapshot,
  sourceRequestedSince,
} from '../../postgres/ports';
import { latestPdfSnapshot, savePdfSnapshot } from '../../postgres/pdf-snapshots';
import { readNightlyPdf, type PdfNightPorts } from './pdf-night';
import { markSourceManualFromEnv } from '../../postgres/sources';
import { upsertBankSources } from '../../postgres/banks';
import { registerBank } from '../../schedule';
import { AMEX_ORIGIN, AMEX_REFERER } from '../../banks/amex-fetch';
import { runBankPage, type BankPorts } from './run';
import { allyAdapter, readAlly } from './57803';
import { readAmex, amexAdapter } from './27471';
import { readTableConfig, type HtmlTableConfig } from './config';
import { CONFIG_BANKS } from './configs';

interface BankSpec {
  sourceId: string;
  institutionId: string;
  name: string;
  url: string;
  timeZone: string;
  /** ADR-028: the config's Truth in Savings PDF. */
  pdfUrl?: string;
}

function portsFor(env: NodeJS.ProcessEnv, spec: BankSpec): BankPorts {
  const url = databaseUrl(env);
  return {
    confirmation: () => withClient(url, (sql) => bankConfirmation(sql, spec.sourceId)),
    previous: () => withClient(url, (sql) => previousBankProducts(sql, spec.institutionId)),
    confirmedIds: () => withClient(url, (sql) => confirmedProductIds(sql, spec.sourceId)),
    saveSnapshot: async (bytes) => {
      const saved = await saveInstitutionSnapshot(env, {
        sourceId: spec.sourceId,
        sha256: sha256Hex(bytes),
        bytes,
      });
      return saved.snapshotId;
    },
    commit: (input) => withClient(url, (sql) => commitBankProducts(sql, input)),
    markManual: (reason) => markSourceManualFromEnv(env, spec.sourceId, reason),
    requestedSince: (windowStart) =>
      withClient(url, (sql) => sourceRequestedSince(sql, spec.sourceId, windowStart)),
    finishJob: (job) =>
      withClient(url, (sql) =>
        finishJob(sql, {
          sourceId: spec.sourceId,
          domain: 'bank_products',
          ...job,
        }),
      ),
  };
}

async function ensureBank(env: NodeJS.ProcessEnv, spec: BankSpec): Promise<boolean> {
  return withClient(databaseUrl(env), async (sql) => {
    await upsertBankSources(sql, [
      {
        sourceId: spec.sourceId,
        institutionId: spec.institutionId,
        name: spec.name,
        url: spec.url,
        timeZone: spec.timeZone,
        cohort: 'pilot',
        ratesChannel: 'unchecked',
      },
    ]);
    const result = await sql.query(`select excluded from sources where id = $1`, [spec.sourceId]);
    return result.rows[0]?.['excluded'] === true;
  });
}

function pdfPorts(env: NodeJS.ProcessEnv, sourceId: string): PdfNightPorts {
  return {
    latest: () => withClient(databaseUrl(env), (sql) => latestPdfSnapshot(sql, sourceId)),
    download: (path) => downloadRawSnapshot(env, path),
    save: async (bytes, validators) => {
      await savePdfSnapshot(env, { sourceId, bytes, validators });
    },
  };
}

function dayOf(iso: string): string {
  return iso.slice(0, 10);
}

/** Every bank shares the session the schedule opened (one transport, `scrapeFetch`). */
async function runHtmlBank(
  env: NodeJS.ProcessEnv,
  client: Parameters<typeof runBankPage>[0]['client'],
  spec: BankSpec,
  read: (text: string, pdf: string | null) => ReturnType<typeof readAlly>,
): Promise<void> {
  const { pdfUrl } = spec;
  const excluded = await ensureBank(env, spec);
  const now = () => new Date().toISOString();
  const retrievedDay = dayOf(now());
  await runBankPage({
    client,
    request: { sourceId: spec.sourceId, url: spec.url, timeZone: spec.timeZone, excluded },
    institutionId: spec.institutionId,
    retrievedDay,
    read,
    ...(pdfUrl === undefined
      ? {}
      : {
          pdf: () =>
            readNightlyPdf({
              client,
              sourceId: spec.sourceId,
              url: pdfUrl,
              pageUrl: spec.url,
              timeZone: spec.timeZone,
              ports: pdfPorts(env, spec.sourceId),
            }),
        }),
    ports: portsFor(env, spec),
    log: writeStdout,
    now,
  });
}

/** The three owner banks. A second call is refused by `registerBank`. */
export function registerPilotBanks(): void {
  registerBank(allyAdapter.sourceId, (env, client) =>
    runHtmlBank(
      env,
      client,
      {
        sourceId: allyAdapter.sourceId,
        institutionId: allyAdapter.institutionId,
        name: 'Ally Bank',
        url: allyAdapter.url,
        timeZone: allyAdapter.timeZone,
      },
      readAlly,
    ),
  );
  registerBank(amexAdapter.sourceId, async (env, client) => {
    const spec: BankSpec = {
      sourceId: amexAdapter.sourceId,
      institutionId: amexAdapter.institutionId,
      name: 'American Express National Bank',
      url: amexAdapter.url,
      timeZone: amexAdapter.timeZone,
    };
    const excluded = await ensureBank(env, spec);
    const now = () => new Date().toISOString();
    const retrievedDay = dayOf(now());
    await runBankPage({
      client,
      request: {
        sourceId: spec.sourceId,
        url: spec.url,
        timeZone: spec.timeZone,
        excluded,
        headers: { origin: AMEX_ORIGIN, referer: AMEX_REFERER },
      },
      institutionId: spec.institutionId,
      retrievedDay,
      read: (text) => readAmex(text, retrievedDay),
      ports: portsFor(env, spec),
      log: writeStdout,
      now,
    });
  });
  registerConfigBanks(CONFIG_BANKS);
}

/**
 * Banks read by configuration: the repository list and, before a bank-rates run, the active
 * `adapter_configs` rows. A bank the repository already reads keeps its repository config.
 */
export function registerConfigBanks(configs: readonly HtmlTableConfig[]): void {
  const repository = new Set(CONFIG_BANKS.map((config) => config.institutionId));
  for (const config of configs) {
    if (configs !== CONFIG_BANKS && repository.has(config.institutionId)) continue;
    const sourceId = `bank:${config.institutionId}`;
    registerBank(sourceId, (env, client) =>
      runHtmlBank(
        env,
        client,
        {
          sourceId,
          institutionId: config.institutionId,
          name: config.bankName,
          url: config.url,
          timeZone: config.timeZone,
          ...(config.pdf === undefined ? {} : { pdfUrl: config.pdf.url }),
        },
        (html, pdf) => readTableConfig(config, html, pdf),
      ),
    );
  }
}
