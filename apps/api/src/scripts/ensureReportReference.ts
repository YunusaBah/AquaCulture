import { prisma } from '../lib/prisma';

/**
 * The Render database was initially provisioned with prisma db push, which
 * creates the Prisma tables but does not execute the SQL migrations that
 * install the shared report-reference sequence/function.
 *
 * Keep this bootstrap idempotent so every service start can safely verify
 * the database helper without changing existing application data.
 */
async function ensureReportReferenceInfrastructure(): Promise<void> {
  await prisma.$executeRawUnsafe(`
    DO $bootstrap$
    BEGIN
      IF to_regclass('public.report_reference_seq') IS NULL THEN
        IF to_regclass('public.finance_transaction_reference_seq') IS NOT NULL THEN
          ALTER SEQUENCE public.finance_transaction_reference_seq RENAME TO report_reference_seq;
        ELSE
          CREATE SEQUENCE public.report_reference_seq START WITH 1 INCREMENT BY 1;
        END IF;
      END IF;
    END;
    $bootstrap$;
  `);

  await prisma.$executeRawUnsafe(`
    CREATE OR REPLACE FUNCTION public.next_report_reference() RETURNS TEXT
    LANGUAGE plpgsql
    AS $function$
    DECLARE
      sequence_number BIGINT;
      prefix_number BIGINT;
      prefix TEXT;
      candidate TEXT;
      char_position INTEGER;
    BEGIN
      LOOP
        sequence_number := nextval('public.report_reference_seq');
        prefix_number := (sequence_number - 1) / 100;
        prefix := '';

        FOR char_position IN 1..5 LOOP
          prefix := CHR(65 + (prefix_number % 26)::INTEGER) || prefix;
          prefix_number := prefix_number / 26;
        END LOOP;

        IF prefix_number > 0 THEN
          RAISE EXCEPTION 'Report reference ID sequence is exhausted';
        END IF;

        candidate := prefix || '-' || LPAD((sequence_number % 100)::TEXT, 2, '0');

        -- The sequence is shared across all report-ID and finance-ID tables.
        -- Skip any value already present after a database was provisioned
        -- without its original migration history.
        IF NOT EXISTS (SELECT 1 FROM public."User" WHERE "reportId" = candidate)
          AND NOT EXISTS (SELECT 1 FROM public."Task" WHERE "reportId" = candidate)
          AND NOT EXISTS (SELECT 1 FROM public."InventoryItem" WHERE "reportId" = candidate)
          AND NOT EXISTS (SELECT 1 FROM public."FinanceRecord" WHERE "transactionId" = candidate)
        THEN
          RETURN candidate;
        END IF;
      END LOOP;
    END;
    $function$;
  `);

  const [verification] = await prisma.$queryRaw<
    Array<{ functionExists: boolean; sequenceExists: boolean }>
  >`
    SELECT
      to_regprocedure('public.next_report_reference()') IS NOT NULL AS "functionExists",
      to_regclass('public.report_reference_seq') IS NOT NULL AS "sequenceExists"
  `;

  if (!verification?.functionExists || !verification?.sequenceExists) {
    throw new Error('Report reference database function/sequence could not be verified.');
  }

  console.log('Report reference database infrastructure is ready.');
}

ensureReportReferenceInfrastructure()
  .catch((error) => {
    console.error('Failed to prepare report reference database infrastructure:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
