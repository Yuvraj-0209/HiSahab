/* Lube stock: what is on the shelf, what was bought, and what a count shows (CLAUDE.md §6.12).
 *
 * ## The count screen does not say what to expect
 *
 * A count typed beside the answer is not a second observation (§4.7). The sheet it reads has no such
 * figure to show, and "Count the shelf" is a screen of its own, so the stock list is not behind it.
 *
 * ## Nobody is blamed here
 *
 * A missing bottle is a number and a cost. There is no button that books it to a person, and a note
 * is how it gets explained.
 */

import { type ReactNode, useRef, useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useParams } from "react-router";
import { ClipboardTextIcon, PlusIcon, ReceiptIcon, TrashIcon } from "@phosphor-icons/react";
import { api } from "../api/client";
import { apiKey, useApiQuery, useRefreshApi, useServerTotal } from "../api/queries";
import { useSubmission } from "../api/submission";
import type { Schemas } from "../api/types";
import { ScreenTitle } from "../app/chrome";
import { sharedSource, useGo } from "../app/navigation";
import { useSession } from "../app/session";
import { format } from "../lib/money";
import { packs, productLabel } from "../lib/products";
import { satisfies } from "../lib/roles";
import { businessDate, todayAtOutlet } from "../lib/time";
import { reportFailure } from "../ui/feedback";
import { CONTROL, SelectField, TextField, useForm } from "../ui/form";
import { useArrival } from "../ui/motion";
import { Button, Card, Empty, ErrorCard, LinkTile, ListCard, ListRow, Notice, Pill, RowLink, SectionLabel, Skeleton, TruncationNotice } from "../ui/primitives";
import { ReceiptButton } from "../ui/receipt";
import { ReceiptUpload, UPLOADING_REASON } from "../ui/ReceiptUpload";
import { isLive, ReversalBadge, ReversalForm } from "../ui/reversal";
import { Sheet } from "../ui/Sheet";
import { notify } from "../ui/toast";

type Count = Schemas["CountResponse"];
type Purchase = Schemas["PurchaseResponse"];
type Product = Schemas["ProductResponse"];
type Shift = Schemas["ShiftResponse"];

const plural = (count: number) => `${count} pack${count === 1 ? "" : "s"}`;

/** What a count shows, in words. Waiting is not the same as nothing missing (§6.12). */
export function countVerdict(count: Count): { text: string; kind: "neutral" | "short" | "surplus" | "open" } {
  if (count.is_first) return { text: "starting stock", kind: "neutral" };
  if (count.waiting || count.missing === null) return { text: `compares once ${businessDate(count.business_date)} is entered`, kind: "neutral" };
  if (count.missing > 0) return { text: `${count.missing} missing`, kind: "short" };
  if (count.missing < 0) return { text: `${-count.missing} more than expected`, kind: "surplus" };
  return { text: "all there", kind: "open" };
}

/* --- the shelf ------------------------------------------------------------------------------ */

export function StockScreen() {
  const navigate = useGo();
  const { me } = useSession();
  const stock = useApiQuery<Schemas["StockRow"][]>("/product-stock");
  const list = useRef<HTMLDivElement>(null);
  useArrival(list, Boolean(stock.data));

  if (stock.isPending) {
    return (
      <>
        <ScreenTitle title="Lube stock" />
        <Skeleton shape="list" rows={5} />
      </>
    );
  }
  if (!stock.data) {
    return (
      <>
        <ScreenTitle title="Lube stock" />
        <ErrorCard error={stock.error} onRetry={() => void stock.refetch()} />
      </>
    );
  }
  const rows = stock.data;
  if (!rows.length) {
    return (
      <>
        <ScreenTitle title="Lube stock" />
        <Card>
          <p className="text-body text-ink">No products yet. Add each oil and coolant you sell, with its price. Then count the shelf once, and the app keeps track from there.</p>
          {satisfies(me.role, "admin") ? (
            <div className="mt-4">
              <Button variant="primary" onClick={() => navigate("/admin/products")}>
                Add products
              </Button>
            </div>
          ) : (
            <p className="mt-2 text-footnote text-ink-muted">Only an admin can add them.</p>
          )}
        </Card>
      </>
    );
  }
  return (
    <>
      <ScreenTitle title="Lube stock" subtitle="Going by what has been entered" />
      <div ref={list} className="flex flex-col gap-5">
        <div data-arrive className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <LinkTile Icon={ClipboardTextIcon} label="Count the shelf" hint="Weekly or monthly, to see what is missing" onClick={() => navigate("/stock/count")} />
          <LinkTile Icon={ReceiptIcon} label="Purchases" hint="Record a bill, or look one up" onClick={() => navigate("/stock/purchases")} />
        </div>
        <section data-arrive>
          <SectionLabel>On the shelf</SectionLabel>
          <ListCard>
            {rows.map((row) => (
              <StockLine key={row.product_id} row={row} onOpen={(event) => navigate(`/stock/products/${row.product_id}`, { shared: sharedSource(event) })} />
            ))}
          </ListCard>
          <p className="mt-2 text-footnote text-ink-muted">Last count, plus what was bought, less what sold. Value is what the packs cost you.</p>
        </section>
      </div>
    </>
  );
}

function StockLine({ row, onOpen }: { row: Schemas["StockRow"]; onOpen: (event: { currentTarget: Element }) => void }) {
  const verdict = row.last_count ? countVerdict(row.last_count) : null;
  const below = row.on_shelf !== null && row.on_shelf < 0;
  return (
    <RowLink onClick={onOpen}>
      <span className="min-w-0 grow">
        <span data-shared-source className="block text-body text-ink">
          {productLabel(row)}
        </span>
        <span className="block text-footnote text-ink-muted">
          {below
            ? "More sold than bought. A purchase is probably not entered yet."
            : row.last_count
              ? `Counted ${businessDate(row.last_count.business_date)}: ${verdict?.text}`
              : "Not counted yet, so its stock is not known"}
        </span>
      </span>
      {row.is_low && !below ? <Pill kind="review">low</Pill> : null}
      {row.is_active ? null : <Pill>not sold now</Pill>}
      <span className="flex shrink-0 flex-col items-end">
        <span className={`tabular text-lead font-semibold ${row.on_shelf === null ? "t-absent" : below ? "text-warning" : "text-ink"}`}>{row.on_shelf === null ? "unknown" : row.on_shelf}</span>
        {row.value === null ? null : <span className="tabular text-caption text-ink-muted">{format(row.value)}</span>}
      </span>
    </RowLink>
  );
}

/* --- counting ------------------------------------------------------------------------------- */

export function CountScreen() {
  const navigate = useGo();
  const [date, setDate] = useState(() => todayAtOutlet());
  const [shown, setShown] = useState<Count[] | null>(null);
  const sheet = useApiQuery<Schemas["SheetRow"][]>("/product-counts/sheet", { business_date: date }, { enabled: date !== "" && shown === null });

  if (shown) return <CountResult counts={shown} date={date} onDone={() => navigate("/stock")} />;
  return (
    <>
      <ScreenTitle title="Count the shelf" />
      <div className="flex flex-col gap-4">
        <Card>
          <div className="flex max-w-sm flex-col gap-1.5">
            <label htmlFor="count-date" className="text-footnote font-medium text-ink-muted">
              Counted after this day's sales
            </label>
            <input id="count-date" type="date" className={CONTROL} value={date} max={todayAtOutlet()} onChange={(event) => setDate(event.target.value)} />
            <p className="text-footnote text-ink-faint">Counting in the morning, before anything sells? Choose the day before.</p>
          </div>
        </Card>
        {date === "" ? null : sheet.isPending ? (
          <Skeleton shape="list" rows={5} />
        ) : !sheet.data ? (
          <ErrorCard error={sheet.error} onRetry={() => void sheet.refetch()} />
        ) : sheet.data.length ? (
          // Keyed by date: the packs typed belong to the day they were counted on.
          <CountForm key={date} date={date} rows={sheet.data} onSaved={setShown} />
        ) : (
          <Empty>No products to count yet.</Empty>
        )}
      </div>
    </>
  );
}

interface Typed {
  count: string;
  cost: string;
}

function CountForm({ date, rows, onSaved }: { date: string; rows: Schemas["SheetRow"][]; onSaved: (counts: Count[]) => void }) {
  const refresh = useRefreshApi();
  const [typed, setTyped] = useState<Record<string, Typed>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const filled = rows.filter((row) => typed[row.product_id]?.count.trim());

  function edit(id: string, change: Partial<Typed>) {
    setTyped((all) => ({ ...all, [id]: { count: "", cost: "", ...all[id], ...change } }));
    setErrors(({ [id]: _, ...rest }) => rest);
  }

  async function submit() {
    const wrong: Record<string, string> = {};
    const lines = filled.map((row): Schemas["CountLineIn"] => {
      const { count, cost } = typed[row.product_id] as Typed;
      const counted = packs(count);
      if (counted === null) wrong[row.product_id] = "Whole packs only.";
      else if (row.needs_cost && counted > 0 && !cost.trim()) wrong[row.product_id] = "This is the first count, so say what one pack cost.";
      return { product_id: row.product_id, counted_quantity: counted ?? 0, ...(row.needs_cost && cost.trim() ? { starting_unit_cost: cost.trim() } : {}) };
    });
    setErrors(wrong);
    if (Object.keys(wrong).length) return;
    setBusy(true);
    try {
      const saved = await api.post<Schemas["CountBatch"]>("/product-counts", { business_date: date, lines } satisfies Schemas["CountCreate"]);
      onSaved(saved.items);
      await refresh();
    } catch (error) {
      reportFailure(error);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <ListCard>
        {rows.map((row) => {
          const label = productLabel(row);
          const error = errors[row.product_id];
          const value = typed[row.product_id];
          return (
            <div key={row.product_id} className="border-b border-hairline py-3 last:border-b-0">
              <div className="flex items-center justify-between gap-3">
                <p className="min-w-0 text-body text-ink">{label}</p>
                {row.already_counted ? (
                  <span className="text-footnote text-ink-muted">already counted</span>
                ) : (
                  <input
                    aria-label={`${label}, packs counted`}
                    aria-invalid={error ? true : undefined}
                    className={`${CONTROL} tabular !w-24 text-center`}
                    inputMode="numeric"
                    autoComplete="off"
                    value={value?.count ?? ""}
                    onChange={(event) => edit(row.product_id, { count: event.target.value })}
                  />
                )}
              </div>
              {row.needs_cost && !row.already_counted && value?.count.trim() && packs(value.count) !== 0 ? (
                <label className="mt-2 flex items-center justify-between gap-3 text-footnote text-ink-muted">
                  What one pack cost you
                  <input className={`${CONTROL} tabular !w-32`} inputMode="decimal" value={value.cost} onChange={(event) => edit(row.product_id, { cost: event.target.value })} />
                </label>
              ) : null}
              {error ? (
                <p role="alert" className="mt-1.5 text-footnote text-short">
                  {error}
                </p>
              ) : null}
            </div>
          );
        })}
      </ListCard>
      <p className="text-footnote text-ink-muted">Type 0 if the shelf is empty. A product left blank is not counted. What the app expected shows once you save.</p>
      <Button variant="primary" block disabled={busy || !filled.length} onClick={() => void submit()}>
        {busy ? "Saving…" : filled.length ? `Save ${filled.length} count${filled.length === 1 ? "" : "s"}` : "Save"}
      </Button>
    </>
  );
}

function CountResult({ counts, date, onDone }: { counts: Count[]; date: string; onDone: () => void }) {
  // Counts explained since, so a note shows where it was typed.
  const [rows, setRows] = useState(counts);
  const [noting, setNoting] = useState<Count | null>(null);
  return (
    <>
      <ScreenTitle title="What the count shows" subtitle={businessDate(date)} />
      <div className="flex flex-col gap-4">
        <ListCard>
          {rows.map((count) => (
            <CountLine key={count.id} count={count} name={productLabel({ name: count.product_name, pack_size: count.pack_size })}>
              {count.missing ? (
                <Button size="sm" onClick={() => setNoting(count)}>
                  {count.note ? "Change the note" : "Add a note"}
                </Button>
              ) : null}
            </CountLine>
          ))}
        </ListCard>
        <Button variant="primary" block onClick={onDone}>
          Done
        </Button>
      </div>
      <Sheet open={noting !== null} onClose={() => setNoting(null)} title="Explain this count" subtitle={noting?.product_name}>
        {noting ? (
          <NoteForm
            count={noting}
            onDone={(saved) => {
              if (saved) setRows((all) => all.map((row) => (row.id === saved.id ? saved : row)));
              setNoting(null);
            }}
          />
        ) : null}
      </Sheet>
    </>
  );
}

function CountLine({ count, name, children }: { count: Count; name: string; children?: ReactNode }) {
  const verdict = countVerdict(count);
  return (
    <div className="border-b border-hairline py-3 last:border-b-0">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-body text-ink">{name}</p>
          <p className="tabular text-footnote text-ink-muted">
            {count.should_be === null ? null : `Should be ${count.should_be}, `}
            {count.should_be === null ? "Counted" : "counted"} {count.counted_quantity}
            {count.missing && count.missing_cost !== null ? ` · cost ${format(count.missing_cost)}` : ""}
          </p>
          {count.missing ? <p className="text-footnote text-ink-muted">{count.note ?? "Not explained"}</p> : count.note ? <p className="text-footnote text-ink-muted">{count.note}</p> : null}
        </div>
        {count.waiting ? <span className="max-w-[11rem] text-right text-footnote text-ink-muted">{verdict.text}</span> : <Pill kind={verdict.kind}>{verdict.text}</Pill>}
      </div>
      {children ? <div className="mt-3 flex flex-wrap gap-2">{children}</div> : null}
    </div>
  );
}

function NoteForm({ count, onDone }: { count: Count; onDone: (saved: Count | null) => void }) {
  const refresh = useRefreshApi();
  const form = useForm({ note: count.note ?? "" });
  const [busy, setBusy] = useState(false);
  async function submit() {
    setBusy(true);
    try {
      onDone(await api.patch<Count>(`/product-counts/${count.id}`, { note: form.values.note } satisfies Schemas["CountUpdate"]));
      notify.success("Note saved.");
      await refresh();
    } catch (error) {
      reportFailure(error, form);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="flex flex-col gap-4">
      <TextField form={form} name="note" label="What happened" hint="For example, used in the generator. An explained count leaves the alerts." />
      <Button variant="primary" block disabled={busy} onClick={() => void submit()}>
        {busy ? "Saving…" : "Save the note"}
      </Button>
    </div>
  );
}

/* --- one product's counts ------------------------------------------------------------------- */

export function ProductHistoryScreen() {
  const { productId = "" } = useParams();
  const stock = useApiQuery<Schemas["StockRow"][]>("/product-stock");
  const counts = useApiQuery<Schemas["CountPage"]>("/product-counts", { product_id: productId });
  const [acting, setActing] = useState<{ kind: "note" | "correct"; count: Count } | null>(null);

  if (stock.isPending || counts.isPending) {
    return (
      <>
        <ScreenTitle title="Counts" />
        <Skeleton shape="list" rows={4} />
      </>
    );
  }
  if (!stock.data || !counts.data) {
    return (
      <>
        <ScreenTitle title="Counts" />
        <ErrorCard error={stock.error ?? counts.error} onRetry={() => void Promise.all([stock.refetch(), counts.refetch()])} />
      </>
    );
  }
  const row = stock.data.find((item) => item.product_id === productId);
  const first = counts.data.items[0];
  const name = row ? productLabel(row) : first ? productLabel({ name: first.product_name, pack_size: first.pack_size }) : undefined;
  return (
    <>
      <ScreenTitle title="Counts" subtitle={name} />
      <div className="flex flex-col gap-4">
        {row ? (
          <Card>
            <ListRow label="On the shelf now" value={row.on_shelf === null ? <span className="t-absent">not known</span> : plural(row.on_shelf)} strong />
            <ListRow label="What they cost" value={format(row.value, { absent: "not known" })} />
            <ListRow label="Warn when down to" value={row.low_stock_level === null ? <span className="t-absent">no warning set</span> : plural(row.low_stock_level)} />
          </Card>
        ) : null}
        {counts.data.items.length ? (
          <ListCard>
            {counts.data.items.map((count) => (
              <CountLine key={count.id} count={count} name={businessDate(count.business_date)}>
                {count.missing ? (
                  <Button size="sm" onClick={() => setActing({ kind: "note", count })}>
                    {count.note ? "Change the note" : "Add a note"}
                  </Button>
                ) : null}
                <Button size="sm" onClick={() => setActing({ kind: "correct", count })}>
                  Correct
                </Button>
              </CountLine>
            ))}
          </ListCard>
        ) : (
          <Empty>Never counted. Its first count sets the starting stock.</Empty>
        )}
        {counts.data.truncated ? <TruncationNotice count={counts.data.items.length} /> : null}
        <p className="text-footnote text-ink-muted">A sale or a purchase entered late for an earlier day changes what that day's count says was missing.</p>
      </div>
      <Sheet
        open={acting !== null}
        onClose={() => setActing(null)}
        title={acting?.kind === "note" ? "Explain this count" : "Correct this count"}
        subtitle={acting ? businessDate(acting.count.business_date) : undefined}
      >
        {acting?.kind === "note" ? <NoteForm count={acting.count} onDone={() => setActing(null)} /> : null}
        {acting?.kind === "correct" ? <CorrectForm count={acting.count} onDone={() => setActing(null)} /> : null}
      </Sheet>
    </>
  );
}

function CorrectForm({ count, onDone }: { count: Count; onDone: () => void }) {
  const refresh = useRefreshApi();
  const form = useForm({
    counted_quantity: String(count.counted_quantity),
    starting_unit_cost: count.starting_unit_cost ?? "",
    business_date: count.business_date,
    reason: "",
  });
  const [busy, setBusy] = useState(false);
  async function submit() {
    form.clearErrors();
    const { reason, counted_quantity, starting_unit_cost, business_date } = form.changes();
    const body: Schemas["CountUpdate"] = {};
    if (counted_quantity !== undefined) {
      const right = packs(counted_quantity);
      if (right === null) return form.setError("counted_quantity", "Whole packs only.");
      body.counted_quantity = right;
    }
    if (starting_unit_cost) body.starting_unit_cost = starting_unit_cost;
    if (business_date) body.business_date = business_date;
    if (!Object.keys(body).length) return onDone();
    if ((reason ?? "").trim().length < 3) return form.setError("reason", "Say what was wrong: at least 3 characters.");
    body.reason = reason as string;
    setBusy(true);
    try {
      await api.patch(`/product-counts/${count.id}`, body);
      onDone();
      notify.success("Corrected.");
      await refresh();
    } catch (error) {
      reportFailure(error, form);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="flex flex-col gap-4">
      <p className="text-footnote text-ink-muted">Only for a count that was typed wrong. If packs really are missing, leave the count and add a note.</p>
      <TextField form={form} name="counted_quantity" label="Packs counted" inputMode="numeric" required />
      {count.is_first ? <TextField form={form} name="starting_unit_cost" label="What one pack cost you" inputMode="decimal" /> : null}
      <TextField form={form} name="business_date" label="Counted after this day's sales" type="date" max={todayAtOutlet()} required />
      <TextField form={form} name="reason" label="What was wrong" required hint="Kept in the audit log with the old count." />
      <Button variant="primary" block disabled={busy} onClick={() => void submit()}>
        {busy ? "Saving…" : "Save the correction"}
      </Button>
    </div>
  );
}

/* --- purchases ------------------------------------------------------------------------------ */

export function PurchasesScreen() {
  const purchases = useInfiniteQuery({
    queryKey: apiKey("/product-purchases"),
    queryFn: ({ pageParam }) => api.get<Schemas["PurchasePage"]>("/product-purchases", { limit: 25, cursor: pageParam }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_cursor,
  });
  const products = useApiQuery<Product[]>("/products", { include_inactive: true });
  const open = useApiQuery<Shift>("/shifts/current", undefined, { absentOn: ["NO_OPEN_SHIFT"] });
  const [adding, setAdding] = useState(false);
  const [cancelling, setCancelling] = useState<Purchase | null>(null);

  if (purchases.isPending || products.isPending || open.isPending) {
    return (
      <>
        <ScreenTitle title="Purchases" />
        <Skeleton rows={3} />
      </>
    );
  }
  const failed = purchases.error ?? products.error ?? open.error;
  if (failed || !products.data || !purchases.data) {
    return (
      <>
        <ScreenTitle title="Purchases" />
        <ErrorCard error={failed} onRetry={() => void Promise.all([purchases.refetch(), products.refetch(), open.refetch()])} />
      </>
    );
  }
  const rows = purchases.data.pages.flatMap((page) => page.items);
  return (
    <>
      <ScreenTitle title="Purchases" subtitle="Lube stock" />
      <div className="flex flex-col gap-4">
        <Button variant="primary" block icon={<PlusIcon size={16} weight="bold" aria-hidden />} disabled={!products.data.length} onClick={() => setAdding(true)}>
          Record a purchase
        </Button>
        {rows.length ? (
          rows.map((row) => <PurchaseCard key={row.id} purchase={row} onCancel={() => setCancelling(row)} />)
        ) : (
          <Empty>No purchases recorded. Each bill you enter adds to the shelf at what it cost.</Empty>
        )}
        {purchases.hasNextPage ? (
          <Button block disabled={purchases.isFetchingNextPage} onClick={() => void purchases.fetchNextPage()}>
            {purchases.isFetchingNextPage ? "Loading…" : "Show older"}
          </Button>
        ) : null}
      </div>
      <Sheet open={adding} onClose={() => setAdding(false)} title="Record a purchase">
        {adding ? <PurchaseForm products={products.data} openShift={open.data ?? null} onDone={() => setAdding(false)} /> : null}
      </Sheet>
      <Sheet open={cancelling !== null} onClose={() => setCancelling(null)} title="Reverse this purchase" subtitle={cancelling?.supplier}>
        {cancelling ? <ReversePurchase purchase={cancelling} products={products.data} onDone={() => setCancelling(null)} /> : null}
      </Sheet>
    </>
  );
}

function PurchaseCard({ purchase, onCancel }: { purchase: Purchase; onCancel: () => void }) {
  return (
    <Card>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-body font-semibold text-ink">{purchase.supplier}</h2>
          <p className="text-footnote text-ink-muted">
            {[businessDate(purchase.business_date), purchase.bill_reference ? `bill ${purchase.bill_reference}` : null, purchase.paid_from_locker ? "paid from the locker" : "not from the locker"]
              .filter(Boolean)
              .join(" · ")}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <ReversalBadge row={purchase} />
          <span className="tabular text-subhead text-ink">{format(purchase.total)}</span>
        </div>
      </div>
      <div className="mt-2">
        {purchase.lines.map((line) => (
          <ListRow key={line.product_id} label={`${productLabel({ name: line.product_name, pack_size: line.pack_size })} × ${line.quantity}`} value={format(line.line_cost)} />
        ))}
      </div>
      {purchase.reversal_reason ? <p className="mt-2 text-footnote text-ink-muted">Reason: {purchase.reversal_reason}</p> : null}
      <div className="mt-3 flex flex-wrap gap-2">
        <ReceiptButton attachmentId={purchase.attachment_id} label="View bill" />
        {isLive(purchase) ? (
          <Button size="sm" variant="danger" onClick={onCancel}>
            Reverse
          </Button>
        ) : null}
      </div>
    </Card>
  );
}

/** One line of a bill as typed. `key` is the row's own, so removing one does not shuffle the rest. */
interface BillLine {
  key: number;
  product_id: string;
  quantity: string;
  line_cost: string;
}

const blankLine = (key: number): BillLine => ({ key, product_id: "", quantity: "", line_cost: "" });
const isBlank = (line: BillLine) => !line.product_id && !line.quantity.trim() && !line.line_cost.trim();
const MONEY = /^\d+(\.\d{1,2})?$/;

function billProblem(lines: BillLine[]): string | null {
  const typed = lines.filter((line) => !isBlank(line));
  if (!typed.length) return "Add at least one product from the bill.";
  if (typed.some((line) => !line.product_id)) return "Choose the product on every line.";
  if (typed.some((line) => !packs(line.quantity))) return "Every line needs how many packs came, as a whole number.";
  if (typed.some((line) => !MONEY.test(line.line_cost.trim()))) return "Every line needs what it cost, as printed on the bill.";
  return null;
}

const billLines = (lines: BillLine[]): Schemas["PurchaseLineIn"][] =>
  lines.filter((line) => !isBlank(line)).map((line) => ({ product_id: line.product_id, quantity: packs(line.quantity) ?? 0, line_cost: line.line_cost.trim() }));

function BillLines({ products, lines, onChange }: { products: Product[]; lines: BillLine[]; onChange: (lines: BillLine[]) => void }) {
  const edit = (key: number, change: Partial<BillLine>) => onChange(lines.map((line) => (line.key === key ? { ...line, ...change } : line)));
  const ready = billProblem(lines) === null;
  const sum = useServerTotal<Schemas["PurchaseTotal"]>("/product-purchases/preview", ready ? { lines: billLines(lines) } : null);
  return (
    <div className="flex flex-col gap-3">
      {lines.map((line, index) => (
        <fieldset key={line.key} className="flex flex-col gap-3 rounded-[var(--radius-control)] border border-hairline p-3">
          <legend className="sr-only-text">Bill line {index + 1}</legend>
          <div className="flex items-end gap-2">
            <label className="flex min-w-0 grow flex-col gap-1.5 text-footnote font-medium text-ink-muted">
              Product
              <select className={CONTROL} value={line.product_id} onChange={(event) => edit(line.key, { product_id: event.target.value })}>
                <option value="">Choose</option>
                {products.map((product) => (
                  <option key={product.id} value={product.id}>
                    {productLabel(product)}
                  </option>
                ))}
              </select>
            </label>
            {lines.length > 1 ? (
              <Button className="!h-12 !px-3" aria-label={`Remove line ${index + 1}`} onClick={() => onChange(lines.filter((other) => other.key !== line.key))}>
                <TrashIcon size={18} aria-hidden />
              </Button>
            ) : null}
          </div>
          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1.5 text-footnote font-medium text-ink-muted">
              Packs
              <input className={`${CONTROL} tabular`} inputMode="numeric" value={line.quantity} onChange={(event) => edit(line.key, { quantity: event.target.value })} />
            </label>
            <label className="flex flex-col gap-1.5 text-footnote font-medium text-ink-muted">
              Line total with GST
              <input className={`${CONTROL} tabular`} inputMode="decimal" value={line.line_cost} onChange={(event) => edit(line.key, { line_cost: event.target.value })} />
            </label>
          </div>
        </fieldset>
      ))}
      <Button block icon={<PlusIcon size={16} aria-hidden />} onClick={() => onChange([...lines, blankLine(Math.max(...lines.map((line) => line.key)) + 1)])}>
        Another product
      </Button>
      <div className="border-t border-hairline">
        <ListRow label="Comes to" detail="Should match the total on the bill" value={sum ? format(sum.total) : ready ? "…" : <span className="t-absent">not yet</span>} strong />
      </div>
    </div>
  );
}

function PurchaseForm({ products, openShift, onDone }: { products: Product[]; openShift: Shift | null; onDone: () => void }) {
  const submission = useSubmission("POST", "/product-purchases");
  const refresh = useRefreshApi();
  // No default: which purse paid moves the locker, so it is answered and never assumed (§5.2).
  const form = useForm({ paid: "", business_date: todayAtOutlet(), supplier: "", bill_reference: "" });
  const [lines, setLines] = useState<BillLine[]>([blankLine(0)]);
  const [attachmentId, setAttachmentId] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [busy, setBusy] = useState(false);
  const locker = form.values.paid === "locker" && openShift !== null;

  async function submit() {
    form.clearErrors();
    const values = form.values;
    if (!values.paid) return form.setError("paid", "Say where the money came from.");
    if (values.paid === "locker" && !openShift) return form.setError("paid", "Cash leaves the locker on an open shift, and none is open.");
    if (!values.supplier.trim()) return form.setError("supplier", "Who was it bought from?");
    const wrong = billProblem(lines);
    if (wrong) return notify.error(wrong);
    const body: Schemas["PurchaseCreate"] = {
      supplier: values.supplier,
      attachment_id: attachmentId as string,
      lines: billLines(lines),
      ...(locker ? { shift_id: openShift.id } : { business_date: values.business_date }),
      ...(values.bill_reference.trim() ? { bill_reference: values.bill_reference } : {}),
    };
    setBusy(true);
    try {
      const saved = await submission.run<Purchase>(body);
      onDone();
      notify.success(`Purchase recorded: ${format(saved.total)}.`);
      await refresh();
    } catch (error) {
      reportFailure(error, form, () => void submit());
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <SelectField
        form={form}
        name="paid"
        label="Paid from"
        required
        options={[
          { value: "", label: "Choose" },
          ...(openShift ? [{ value: "locker", label: `The locker, on ${businessDate(openShift.business_date)}` }] : []),
          { value: "other", label: "The bank, or not paid yet" },
        ]}
        hint={openShift ? "Paying from the locker lowers the cash expected in it. It is never counted as an expense." : "To record cash from the locker, the day's shift has to be open."}
      />
      {form.values.paid === "other" ? <TextField form={form} name="business_date" label="Date on the bill" type="date" max={todayAtOutlet()} required /> : null}
      <TextField form={form} name="supplier" label="Supplier" required />
      <TextField form={form} name="bill_reference" label="Bill number (optional)" />
      <BillLines products={products.filter((product) => product.is_active)} lines={lines} onChange={setLines} />
      {form.values.paid ? (
        <ReceiptUpload
          shiftId={locker ? openShift.id : undefined}
          businessDate={form.values.business_date}
          attachmentId={attachmentId}
          label="Photo of the bill (required)"
          onUploaded={setAttachmentId}
          onUploading={setUploading}
        />
      ) : (
        <Notice>Choose where the money came from, then add the photo of the bill.</Notice>
      )}
      <Button
        variant="primary"
        block
        disabled={busy || uploading || !attachmentId}
        reason={uploading ? UPLOADING_REASON : "A photo of the bill is required before this can be saved."}
        onClick={() => void submit()}
      >
        {busy ? "Saving…" : "Record purchase"}
      </Button>
    </div>
  );
}

function ReversePurchase({ purchase, products, onDone }: { purchase: Purchase; products: Product[]; onDone: () => void }) {
  const [again, setAgain] = useState(false);
  const [lines, setLines] = useState<BillLine[]>(() =>
    purchase.lines.map((line, key) => ({ key, product_id: line.product_id, quantity: String(line.quantity), line_cost: line.line_cost })),
  );
  return (
    <ReversalForm
      path={`/product-purchases/${purchase.id}/reversals`}
      amount={purchase.total}
      description={`${purchase.supplier}. The photo of the bill carries over.`}
      correction={{
        fields: again ? (
          <div className="flex flex-col gap-3">
            <BillLines products={products} lines={lines} onChange={setLines} />
            <Button size="sm" variant="plain" onClick={() => setAgain(false)}>
              Just cancel it
            </Button>
          </div>
        ) : (
          <Button block onClick={() => setAgain(true)}>
            Record it again, corrected
          </Button>
        ),
        body: () => (again ? (billProblem(lines) ?? { replacement_lines: billLines(lines) }) : null),
      }}
      onDone={onDone}
    />
  );
}
