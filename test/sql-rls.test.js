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

test("preserves original schema on ALTER TABLE myschema.foo RENAME TO bar", () => {
  const findings = analyzeSqlMigrations([
    {
      path: "001_init.sql",
      content: `
        CREATE TABLE myschema.foo (id int PRIMARY KEY);
        ALTER TABLE myschema.foo RENAME TO bar;
      `
    }
  ]);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].ruleId, "sql/missing-rls");
  assert.match(findings[0].title, /myschema\.bar/);

  const fixed = analyzeSqlMigrations([
    {
      path: "001_init.sql",
      content: `
        CREATE TABLE myschema.foo (id int PRIMARY KEY);
        ALTER TABLE myschema.foo RENAME TO bar;
        ALTER TABLE myschema.bar ENABLE ROW LEVEL SECURITY;
      `
    }
  ]);
  assert.equal(fixed.length, 0);
});

test("rejects unsafe SET search_path containing pg_temp or $user", () => {
  const findings = analyzeSqlMigrations([
    {
      path: "001_unsafe_sp.sql",
      content: `
        CREATE FUNCTION public.fn_pgtemp() RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$ BEGIN END; $$;
        CREATE FUNCTION public.fn_dollar_user() RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '$user', public AS $$ BEGIN END; $$;
        CREATE FUNCTION public.fn_safe() RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$ BEGIN END; $$;
        CREATE FUNCTION public.fn_later_unsafe() RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$ BEGIN END; $$;
        ALTER FUNCTION public.fn_later_unsafe() SET search_path = public, pg_temp;
      `
    }
  ]);
  assert.equal(findings.length, 3);
  assert.ok(findings.every((f) => f.ruleId === "sql/security-definer-search-path"));
});

test("tracks overloaded functions by signature and supports CREATE/ALTER/DROP PROCEDURE", () => {
  const findings = analyzeSqlMigrations([
    {
      path: "001_overloads.sql",
      content: `
        CREATE FUNCTION public.do_work(x int) RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN END; $$;
        CREATE FUNCTION public.do_work(x text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$ BEGIN END; $$;
        CREATE PROCEDURE public.proc_bad() LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN END; $$;
        CREATE PROCEDURE public.proc_fixed() LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN END; $$;
        ALTER PROCEDURE public.proc_fixed() SET search_path = '';
        CREATE PROCEDURE public.proc_dropped() LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN END; $$;
        DROP PROCEDURE public.proc_dropped;
      `
    }
  ]);

  assert.equal(findings.length, 2);
  assert.ok(findings.some((f) => f.title.includes('function "public.do_work"')));
  assert.ok(findings.some((f) => f.title.includes('procedure "public.proc_bad"')));
});

test("handles PostgreSQL E'...' backslash escapes, trivial OR predicates, and deep paren nesting in linear time", () => {
  const stmts = splitSqlStatements(`
    SELECT E'it\\'s; not a split';
    CREATE FUNCTION public.esc_fn() RETURNS void LANGUAGE plpgsql SECURITY DEFINER
    AS E'BEGIN PERFORM \\'SET search_path = public\\'; END;';
  `);
  assert.equal(stmts.length, 2);

  const deepParens = `${"(".repeat(10000)}true${")".repeat(10000)}`;
  const start = performance.now();
  const findings = analyzeSqlMigrations([
    {
      path: "001_predicates.sql",
      content: `
        CREATE FUNCTION public.esc_fn() RETURNS void LANGUAGE plpgsql SECURITY DEFINER
        AS E'BEGIN PERFORM \\'SET search_path = public\\'; END;';
        CREATE TABLE public.items (id int PRIMARY KEY, user_id uuid);
        ALTER TABLE public.items ENABLE ROW LEVEL SECURITY;
        CREATE POLICY "p1" ON public.items FOR UPDATE USING (auth.uid() = user_id OR true);
        CREATE POLICY "p2" ON public.items FOR INSERT WITH CHECK (0 = 0);
        CREATE POLICY "p3" ON public.items FOR DELETE USING (NOT false);
        CREATE POLICY "p4" ON public.items FOR UPDATE USING ('t'::boolean);
        CREATE POLICY "p5" ON public.items FOR UPDATE USING (${deepParens});
        CREATE POLICY "p_safe" ON public.items FOR UPDATE USING (auth.uid() = user_id AND true);
      `
    }
  ]);
  const elapsedMs = performance.now() - start;

  assert.ok(elapsedMs < 300, `Expected linear runtime, took ${elapsedMs}ms`);
  assert.equal(findings.filter((f) => f.ruleId === "sql/security-definer-search-path").length, 1);
  assert.equal(findings.filter((f) => f.ruleId === "sql/permissive-write-policy").length, 5);
});
