import test from "node:test";
import assert from "node:assert/strict";
import { analyzeSqlMigrations, splitSqlStatements } from "../src/checks/sql-rls.js";

test("splitSqlStatements handles comments, single quotes, and dollar-quoted blocks", () => {
  const sql = `
    -- Leading comment; should not split
    /* Nested /* comment; */ still comment */
    CREATE FUNCTION public.fn() RETURNS void AS $body$
    BEGIN
      PERFORM 'semi;colon';
      /* comment inside body */
    END;
    $body$ LANGUAGE plpgsql;
    CREATE TABLE public.items (id int);
  `;
  const stmts = splitSqlStatements(sql);
  assert.equal(stmts.length, 2);
  assert.match(stmts[0].sql, /^CREATE FUNCTION/i);
  assert.match(stmts[1].sql, /^CREATE TABLE/i);
});

test("chronological multi-migration RLS: table in 001_init.sql + RLS in 002_rls.sql passes", () => {
  const findings = analyzeSqlMigrations([
    {
      path: "supabase/migrations/002_rls.sql",
      content: `
        ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
        CREATE POLICY "orders_owner_select" ON public.orders
          FOR SELECT USING (auth.uid() = user_id);
      `
    },
    {
      path: "supabase/migrations/001_init.sql",
      content: `
        CREATE TABLE orders (
          id uuid PRIMARY KEY,
          user_id uuid NOT NULL
        );
      `
    }
  ]);

  assert.equal(findings.length, 0);
});

test("table without RLS fails as critical, and TEMP tables are ignored", () => {
  const findings = analyzeSqlMigrations([
    {
      path: "001_init.sql",
      content: `
        CREATE TEMP TABLE scratch_work (id int);
        CREATE TABLE public.invoices (id uuid PRIMARY KEY);
      `
    }
  ]);

  assert.equal(findings.length, 1);
  assert.equal(findings[0].severity, "critical");
  assert.equal(findings[0].ruleId, "sql/missing-rls");
  assert.match(findings[0].title, /invoices/);
});

test("later DISABLE ROW LEVEL SECURITY overrides earlier ENABLE", () => {
  const findings = analyzeSqlMigrations([
    {
      path: "001_init.sql",
      content: `
        CREATE TABLE public.accounts (id uuid PRIMARY KEY);
        ALTER TABLE public.accounts ENABLE ROW LEVEL SECURITY;
      `
    },
    {
      path: "002_disable.sql",
      content: `ALTER TABLE public.accounts DISABLE ROW LEVEL SECURITY;`
    }
  ]);

  assert.equal(findings.length, 1);
  assert.equal(findings[0].severity, "critical");
  assert.equal(findings[0].file, "002_disable.sql");
});

test("FOR SELECT USING (true) is info only; FOR UPDATE/INSERT USING/WITH CHECK (true) is high", () => {
  const findings = analyzeSqlMigrations([
    {
      path: "001_policies.sql",
      content: `
        CREATE TABLE public.catalog (id int PRIMARY KEY);
        ALTER TABLE public.catalog ENABLE ROW LEVEL SECURITY;
        CREATE POLICY "catalog_public_read" ON public.catalog FOR SELECT USING (true);

        CREATE TABLE public.profiles (id int PRIMARY KEY);
        ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
        CREATE POLICY "profiles_open_update" ON public.profiles FOR UPDATE USING (true);
        CREATE POLICY "profiles_open_insert" ON public.profiles FOR INSERT WITH CHECK ((true));
      `
    }
  ]);

  const selectFindings = findings.filter((f) => f.ruleId === "sql/permissive-select-policy");
  assert.equal(selectFindings.length, 1);
  assert.equal(selectFindings[0].severity, "info");

  const writeFindings = findings.filter((f) => f.ruleId === "sql/permissive-write-policy");
  assert.equal(writeFindings.length, 2);
  assert.ok(writeFindings.every((f) => f.severity === "high"));
});

test("DROP POLICY in later migration clears earlier permissive write policy", () => {
  const findings = analyzeSqlMigrations([
    {
      path: "001_bad.sql",
      content: `
        CREATE TABLE public.notes (id int PRIMARY KEY, user_id uuid);
        ALTER TABLE public.notes ENABLE ROW LEVEL SECURITY;
        CREATE POLICY "notes_all_open" ON public.notes USING (true);
      `
    },
    {
      path: "002_fix.sql",
      content: `
        DROP POLICY "notes_all_open" ON public.notes;
        CREATE POLICY "notes_owner" ON public.notes FOR ALL USING (auth.uid() = user_id);
      `
    }
  ]);

  assert.equal(findings.length, 0);
});

test("SECURITY DEFINER function without SET search_path is flagged; fixed by SET search_path", () => {
  const unsafe = analyzeSqlMigrations([
    {
      path: "001_fn.sql",
      content: `
        CREATE OR REPLACE FUNCTION public.unsafe_fn()
        RETURNS void
        LANGUAGE plpgsql
        SECURITY DEFINER
        AS $$
        BEGIN
          -- SET search_path inside body should not satisfy header check
          PERFORM 1;
        END;
        $$;
      `
    }
  ]);
  assert.equal(unsafe.length, 1);
  assert.equal(unsafe[0].severity, "high");
  assert.equal(unsafe[0].ruleId, "sql/security-definer-search-path");

  const safeInHeader = analyzeSqlMigrations([
    {
      path: "001_fn.sql",
      content: `
        CREATE OR REPLACE FUNCTION public.safe_fn()
        RETURNS void
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = ''
        AS $$
        BEGIN
          PERFORM 1;
        END;
        $$;
      `
    }
  ]);
  assert.equal(safeInHeader.length, 0);

  const fixedLater = analyzeSqlMigrations([
    {
      path: "001_fn.sql",
      content: `
        CREATE FUNCTION public.later_fn() RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN END; $$;
      `
    },
    {
      path: "002_fix_fn.sql",
      content: `ALTER FUNCTION public.later_fn() SET search_path = public;`
    }
  ]);
  assert.equal(fixedLater.length, 0);
});
