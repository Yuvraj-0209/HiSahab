/* A signed-in session against a mocked API, for the smoke suite (Phase 23 D10).
 *
 * Nothing here reaches a real server or a real Supabase project. The browser is given a refresh
 * token before the page loads, so the app's own boot sequence (auth-config, token refresh, /me,
 * /client-config) runs exactly as it does in production -- against routes that answer with the
 * typed fixtures. Any GET without a fixture answers 404 in the API's own envelope, so a screen
 * that calls an endpoint the test forgot to describe shows its real error state rather than
 * hanging.
 */

import type { Page, Route } from "@playwright/test";
import * as fixture from "./fixtures";

const SUPABASE = "https://e2e-test.supabase.co";

/** A body, a Failure, or -- where one path answers differently by query string -- a function
 * of the request URL. */
export type Responses = Record<string, unknown>;

/** A response that is the API's error envelope rather than a 200, e.g. 404 NO_OPEN_SHIFT. */
export class Failure {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly detail = code,
  ) {}
}

export interface MockOptions {
  role?: "attendant" | "manager" | "admin";
  /** `"GET /path"` (path below /api/v1, no query string) -> JSON body. */
  responses?: Responses;
}

export interface Recorded {
  method: string;
  path: string;
  body: unknown;
  headers: Record<string, string>;
}

function json(route: Route, status: number, body: unknown) {
  return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
}

export async function signedIn(page: Page, { role = "admin", responses = {} }: MockOptions = {}): Promise<Recorded[]> {
  const writes: Recorded[] = [];

  await page.addInitScript(() => sessionStorage.setItem("hisahab.refresh", "e2e-refresh-token"));

  await page.route(`${SUPABASE}/auth/v1/token**`, (route) =>
    json(route, 200, { access_token: "e2e-access-token", refresh_token: "e2e-refresh-token" }),
  );

  await page.route("**/api/v1/**", (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace(/^\/api\/v1/, "");
    const key = `${request.method()} ${path}`;

    if (key === "GET /auth-config") return json(route, 200, { supabase_url: SUPABASE, supabase_anon_key: "e2e-anon" });
    if (key === "GET /me") return json(route, 200, fixture.me(role));
    if (key === "GET /client-config") return json(route, 200, fixture.clientConfig);

    if (request.method() !== "GET") {
      const headers = request.headers();
      // A receipt upload is multipart, which has no JSON to record.
      const body: unknown = headers["content-type"]?.startsWith("multipart/") ? null : request.postDataJSON();
      writes.push({ method: request.method(), path, body, headers });
    }
    if (key in responses) {
      let answer = responses[key];
      if (typeof answer === "function") answer = (answer as (url: URL) => unknown)(url);
      if (answer instanceof Failure) {
        return json(route, answer.status, { detail: answer.detail, code: answer.code, request_id: "e2e" });
      }
      return json(route, 200, answer);
    }
    return json(route, 404, { detail: `No fixture for ${key}`, code: "E2E_NO_FIXTURE", request_id: "e2e" });
  });

  return writes;
}

/** Everything the Cash tab reads, over the three-day scenario in fixtures.ts. */
export function cashResponses(): Responses {
  return {
    ...todayResponses("open"),
    "GET /shifts": fixture.shiftPage,
    "GET /daily-summaries": fixture.summaryPage,
    "GET /reports/range": fixture.rangeReport,
    "GET /reports/variance-alerts": fixture.alerts,
    "GET /salesman-shortfalls/outstanding": fixture.shortfallOutstanding,
    [`GET /salesman-shortfalls/${fixture.SALESMAN_ID}/ledger`]: fixture.shortfallLedger,
    // Filtered by day, as the server does (Phase 30).
    "GET /expenses/flagged": (url: URL) => {
      const date = url.searchParams.get("business_date");
      return { ...fixture.flaggedPage, items: fixture.flaggedPage.items.filter((row) => !date || row.business_date === date) };
    },
    "GET /expenses/flagged/by-date": fixture.flaggedByDate,
    [`GET /reports/daily/${fixture.PREVIOUS_DATE}`]: { ...fixture.dailyReport, business_date: fixture.PREVIOUS_DATE, shifts: [{ ...fixture.dailyReport.shifts[0]!, status: "locked" }] },
  };
}

/** One closed day waiting on an admin: a flagged expense, then the lock, then the reconcile. The
 * answers follow the writes, so a test can walk the whole review (Phase 32). */
export function reviewResponses({ flagged = 1, lock }: { flagged?: number; lock?: Failure } = {}): Responses {
  const date = fixture.BUSINESS_DATE;
  const day = { waiting: flagged, status: "closed" as "closed" | "locked", summary: null as null | (typeof fixture.summaryPage.items)[number] };
  const summary = (is_finalised: boolean) => ({
    ...fixture.summaryPage.items[0]!, id: "sum-oct2", business_date: date, actual_counted: null, variance: null, is_finalised,
  });
  return {
    ...todayResponses("closed"),
    "GET /shifts/current": new Failure(404, "NO_OPEN_SHIFT"),
    "GET /salesman-shortfalls/outstanding": fixture.shortfallOutstanding,
    [`GET /shifts/${fixture.SHIFT_ID}`]: () => fixture.shift(day.status),
    "GET /shifts": () => ({ next_cursor: null, items: [fixture.shift(day.status)] }),
    "GET /daily-summaries": () => ({ truncated: false, oldest_unreconciled: day.summary ? null : date, items: day.summary ? [day.summary] : [] }),
    [`GET /reports/daily/${date}`]: () => ({ ...fixture.dailyReport, shifts: [{ ...fixture.dailyReport.shifts[0]!, status: day.status }] }),
    "GET /expenses/flagged": () => ({
      next_cursor: null,
      items: day.waiting
        ? [{ id: "exp-2", shift_id: fixture.SHIFT_ID, business_date: date, category_id: "cat-2", category_code: "MAINTENANCE", amount: "1850.00", description: "Dispenser belt replaced" }]
        : [],
    }),
    [`PATCH /shifts/${fixture.SHIFT_ID}/expenses/exp-2/review`]: () => {
      day.waiting = 0;
      return fixture.expenses.items[1];
    },
    [`PATCH /shifts/${fixture.SHIFT_ID}/lock`]: () => {
      if (lock) return lock;
      day.status = "locked";
      return fixture.shift("locked");
    },
    "POST /daily-summaries": () => (day.summary = summary(false)),
    [`PATCH /daily-summaries/${date}/finalise`]: () => (day.summary = summary(true)),
  };
}

/** Everything a manager's Today screen reads for an open shift. */
export function todayResponses(status: "open" | "closed" | "locked" = "open"): Responses {
  const id = fixture.SHIFT_ID;
  return {
    ...(status === "open" ? { "GET /shifts/current": fixture.shift("open") } : {}),
    [`GET /shifts/${id}`]: fixture.shift(status),
    [`GET /shifts/${id}/sales`]: fixture.sales,
    [`GET /shifts/${id}/collections`]: fixture.collections,
    [`GET /shifts/${id}/expenses`]: fixture.expenses,
    [`GET /shifts/${id}/credit-sales`]: fixture.creditSales,
    [`GET /shifts/${id}/credit-repayments`]: fixture.repayments,
    [`GET /shifts/${id}/bank-deposits`]: fixture.deposits,
    "GET /credit-customers": fixture.customers,
    [`GET /reports/daily/${fixture.BUSINESS_DATE}`]: fixture.dailyReport,
    [`GET /shifts/${id}/readings`]: fixture.worksheet,
    [`GET /shifts/${id}/non-fuel-sales`]: fixture.nonFuelSales,
    [`GET /shifts/${id}/cash-position`]: fixture.cashPosition,
    "GET /expense-categories": fixture.categories,
    "GET /fuel-types": fixture.fuelTypes,
    "GET /products": fixture.products,
    "GET /product-purchases": fixture.purchases,
    // Stands in for the server's arithmetic: a known answer per question, never a sum done here.
    [`POST /shifts/${id}/product-sales/preview`]: { product_total: "1190.00", total: "1190.00" },
  };
}

/** The Lube stock screens (Phase 33). */
export function stockResponses(): Responses {
  return {
    ...todayResponses("open"),
    "GET /product-stock": fixture.stock,
    "GET /product-counts/sheet": fixture.countSheet,
    "GET /product-counts": fixture.oilCounts,
    "POST /product-purchases/preview": { total: "3600.10" },
    "POST /uploads/receipt": { attachment_id: "receipt-1" },
  };
}

/** The Status tab: attendance and salaries (Phase 34). */
export function statusResponses(): Responses {
  return {
    ...todayResponses("open"),
    "GET /salesmen": fixture.salesmen,
    "GET /attendance": fixture.attendance,
    "GET /attendance/recent": fixture.recentCrews,
    "GET /salesmen/khata": fixture.khata,
    [`GET /salesmen/${fixture.RAMESH_ID}/khata`]: fixture.oneKhata,
  };
}

/** Everything the Credit tab and its Bank screens read. */
export function creditResponses(): Responses {
  return {
    "GET /credit-opening-balances": fixture.openingBalances,
    "GET /credit-customers": [...fixture.customers, ...fixture.moreCustomers],
    [`GET /credit-customers/${fixture.CUSTOMER_ID}`]: fixture.customerDetail,
    [`GET /credit-customers/${fixture.CUSTOMER_ID}/ledger`]: fixture.customerLedger,
    "GET /credit-repayments": fixture.datedRepayments,
    "GET /credit-customers/statement": fixture.statement,
    "GET /bank-accounts": fixture.bankAccounts,
    "GET /bank-statements/imports": fixture.imports,
    "GET /bank-transactions": (url: URL) =>
      url.searchParams.get("direction") === "debit" ? fixture.debitLines : fixture.creditLines,
    "GET /bank-statements/reconciliation": fixture.reconciliation,
  };
}

/** The Summary tab's figures come from one endpoint, by design (§14); the expense drill-down
 * lists the rows behind one bar and adds nothing to them (Phase 26). */
export function summaryResponses(): Responses {
  return {
    "GET /reports/summary": fixture.summaryReport,
    "GET /reports/summary/expenses": (url: URL) => fixture.expenseDrill[url.searchParams.get("category") ?? ""] ?? new Failure(404, "CATEGORY_NOT_FOUND"),
  };
}

/** Everything the Admin tab reads. */
export function adminResponses(): Responses {
  return {
    "GET /fuel-types": fixture.fuelTypes,
    "GET /nozzles": fixture.nozzles,
    "GET /fuel-prices/current": fixture.pricesCurrent,
    "GET /fuel-prices": fixture.pricesHistory,
    "GET /fuel-margins/current": fixture.marginsCurrent,
    "GET /fuel-margins": fixture.marginsHistory,
    "GET /expense-categories": fixture.categories,
    "GET /products": fixture.products,
    "GET /salesmen": fixture.salesmen,
    [`GET /salesmen/${fixture.RAMESH_ID}/pay-rates`]: [{ id: "pr-1", pay_amount: "14000.00", per_duties: 15, effective_from: "2026-11-01" }],
    "GET /shift-templates": fixture.shiftTemplates,
    "GET /bank-accounts": fixture.bankAccounts,
    "GET /credit-customers/outstanding": fixture.outstandingCustomers,
    "GET /users": fixture.users,
    [`GET /users/${fixture.SALESMAN_ID}`]: fixture.salesmanDetail,
    "GET /audit-logs": fixture.auditPage,
  };
}
