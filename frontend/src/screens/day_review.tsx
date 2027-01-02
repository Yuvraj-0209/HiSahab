/* What an admin reads before locking a day (Phase 32): the flagged expenses waiting on it, and for
 * each shift the salesman's gap and every entry behind the totals. Used by the day screen
 * (days.tsx), which owns the acts.
 *
 * ## Nothing here is added up
 *
 * Every total comes from the endpoint whose rows it sits above (§14). The only thing counted in
 * the browser is rows.
 *
 * ## One definition of "waiting"
 *
 * Which expenses still need a signature is `GET /expenses/flagged`'s answer, the same predicate the
 * lock uses (§6.7). The shift's own expense rows only lend it the receipt and the payee.
 *
 * ## Read before the lock, not after
 *
 * A flagged expense cannot be reviewed once its shift is locked, and a shortfall booked after the
 * day is reconciled is missing from the stored figure. So both sit above the lock, on this screen.
 */

import { type ReactNode, useState } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import { CaretDownIcon, CheckCircleIcon } from "@phosphor-icons/react";
import { useApiQuery } from "../api/queries";
import type { Schemas } from "../api/types";
import { useGo } from "../app/navigation";
import { format, gapLabel, isNegative, isZero, quantity, reading } from "../lib/money";
import { pricedDifferently, productLabel, saleName, salePricing } from "../lib/products";
import { businessDate } from "../lib/time";
import { Amount } from "../ui/Amount";
import { Button, Card, ErrorCard, HeroFigure, ListRow, Notice, Pill, SectionLabel, Skeleton, TruncationNotice } from "../ui/primitives";
import { ReceiptButton } from "../ui/receipt";
import { isLive, ReversalBadge } from "../ui/reversal";
import { ReviewForm } from "../ui/ReviewExpense";
import { Sheet } from "../ui/Sheet";
import { BookingForm } from "./cash_position";

type Flagged = Schemas["FlaggedExpenseResponse"];
type ShiftBrief = Schemas["ShiftBrief"];

const MODE: Record<string, string> = { cash: "cash", card: "card", upi: "UPI", bank_transfer: "bank transfer", wallet: "wallet" };

/* --- flagged expenses ------------------------------------------------------------------- */

export function FlaggedCard({ query, shifts }: { query: UseQueryResult<Schemas["FlaggedExpensePage"] | null>; shifts: ShiftBrief[] }) {
  const [reviewing, setReviewing] = useState<Flagged | null>(null);
  const items = query.data?.items ?? [];

  if (query.isError) {
    return (
      <div className="lg:col-span-2">
        <ErrorCard error={query.error} onRetry={() => void query.refetch()} />
      </div>
    );
  }
  return (
    <Card className={`lg:col-span-2 ${items.length ? "border-warning" : ""}`}>
      {items.length ? (
        <>
          <div className="flex items-center justify-between gap-3">
            <SectionLabel>Flagged expenses</SectionLabel>
            <Pill kind="review">{items.length} waiting</Pill>
          </div>
          {items.map((expense) => (
            <FlaggedRow key={expense.id} expense={expense} locked={shifts.find((shift) => shift.id === expense.shift_id)?.status === "locked"} onReview={() => setReviewing(expense)} />
          ))}
        </>
      ) : (
        <p className="flex items-center gap-2 text-callout text-ink-muted">
          {query.isPending ? null : <CheckCircleIcon size={20} weight="fill" className="shrink-0 text-accent" aria-hidden />}
          {query.isPending ? "Checking for flagged expenses…" : "No flagged expenses waiting."}
        </p>
      )}
      <Sheet open={reviewing !== null} onClose={() => setReviewing(null)} title="Review expense" subtitle={reviewing?.category_code}>
        {reviewing ? <ReviewForm shiftId={reviewing.shift_id} expense={reviewing} onDone={() => setReviewing(null)} /> : null}
      </Sheet>
    </Card>
  );
}

function FlaggedRow({ expense, locked, onReview }: { expense: Flagged; locked: boolean; onReview: () => void }) {
  // Shared with the shift's own list below (one cached request), for the receipt and the payee.
  const rows = useApiQuery<Schemas["ExpensePage"]>(`/shifts/${expense.shift_id}/expenses`);
  const row = rows.data?.items.find((item) => item.id === expense.id);
  return (
    <div className="border-b border-hairline py-3 last:border-b-0 last:pb-0">
      <div className="flex items-baseline justify-between gap-4">
        <p className="min-w-0 text-body text-ink">{expense.description}</p>
        <span className="text-body font-semibold text-ink">
          <Amount value={expense.amount} />
        </span>
      </div>
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
        <span className="text-footnote text-ink-muted">{[expense.category_code, row?.paid_to, row ? MODE[row.mode] : null].filter(Boolean).join(" · ")}</span>
        <span className="ml-auto flex items-center gap-2">
          {row && !row.attachment_id ? <span className="text-footnote text-ink-muted">no receipt</span> : null}
          <ReceiptButton attachmentId={row?.attachment_id} />
          {locked ? null : (
            <Button size="sm" variant="primary" onClick={onReview}>
              Review
            </Button>
          )}
        </span>
      </div>
    </div>
  );
}

/* --- one shift -------------------------------------------------------------------------- */

export function ShiftReview({ shift, date, numbered }: { shift: ShiftBrief; date: string; numbered: boolean }) {
  const navigate = useGo();
  const base = `/shifts/${shift.id}`;
  const position = useApiQuery<Schemas["CashPositionResponse"]>(`${base}/cash-position`);
  const [booking, setBooking] = useState(false);

  if (position.isPending) return <Skeleton rows={3} />;
  if (position.isError || !position.data) return <ErrorCard error={position.error} onRetry={() => void position.refetch()} />;

  const p = position.data;
  const gap = gapLabel(p.gap);
  const short = p.gap !== null && !isZero(p.gap) && !isNegative(p.gap);
  return (
    <>
      <Card>
        <HeroFigure label={numbered ? `Shift ${shift.sequence}: salesman's cash` : "Salesman's cash"} className={gap.className}>
          {gap.text}
        </HeroFigure>
        <div className="mt-3">
          <ListRow label="Fuel sold" value={<Amount value={p.metered_fuel_sales} />} />
          {isZero(p.non_fuel_sales) ? null : <ListRow label="Oil and other sales" value={<Amount value={p.non_fuel_sales} />} />}
          <ListRow label="Card" value={<Amount value={p.card_total} />} />
          <ListRow label="UPI" value={<Amount value={p.upi_total} />} />
          {isZero(p.wallet_total) ? null : <ListRow label="Wallet" value={<Amount value={p.wallet_total} />} />}
          <ListRow label="Udhaar given" value={<Amount value={p.credit_sales_total} />} />
          <ListRow label="Should hold" value={<Amount value={p.accountable_cash} />} strong />
          <ListRow label="Declared" value={<Amount value={p.declared_cash} absent="not declared" />} strong />
          {isZero(p.shortfalls_booked) ? null : <ListRow label="Already booked as shortfall" value={<Amount value={p.shortfalls_booked} />} />}
        </div>
        {p.incomplete ? <Notice className="mt-3">Some nozzles have no closing reading yet, so these figures are partial.</Notice> : null}
        {short && !isZero(p.cash_expenses) ? (
          // §13.33: the usual explanation, said where the gap is.
          <p className="mt-3 text-footnote text-ink-muted">
            Cash expenses this shift: <Amount value={p.cash_expenses} />. If they were paid from the salesman's own hand, that explains part of the gap.
          </p>
        ) : null}
        <div className="mt-4 flex flex-wrap gap-2">
          {short ? (
            <Button size="sm" onClick={() => setBooking(true)}>
              Book a shortfall
            </Button>
          ) : null}
          <Button size="sm" variant="plain" onClick={() => navigate(`${base}/cash-position`)}>
            Cash position
          </Button>
          <Button size="sm" variant="plain" onClick={() => navigate(base)}>
            Open shift
          </Button>
        </div>
        <Sheet open={booking} onClose={() => setBooking(false)} title="Book a shortfall" subtitle={businessDate(date)}>
          <BookingForm shiftId={shift.id} position={p} onDone={() => setBooking(false)} />
        </Sheet>
      </Card>
      <Entries base={base} shiftId={shift.id} date={date} />
    </>
  );
}

function Entries({ base, shiftId, date }: { base: string; shiftId: string; date: string }) {
  const navigate = useGo();
  const shop = useApiQuery<Schemas["NonFuelSalePage"]>(`${base}/non-fuel-sales`);
  const bills = useApiQuery<Schemas["PurchasePage"]>("/product-purchases", { business_date: date, limit: 100 });
  // Only the bills this shift's cash paid for: the others never touched the locker (§6.12).
  const paidHere = (page: Schemas["PurchasePage"]) => page.items.filter((bill) => bill.shift_id === shiftId);
  const offPrice = (shop.data?.items ?? []).filter((row) => isLive(row) && pricedDifferently(row)).length;
  const expenses = useApiQuery<Schemas["ExpensePage"]>(`${base}/expenses`);
  const sales = useApiQuery<Schemas["CreditSalePage"]>(`${base}/credit-sales`);
  const repayments = useApiQuery<Schemas["CreditRepaymentPage"]>(`${base}/credit-repayments`);
  const deposits = useApiQuery<Schemas["BankDepositPage"]>(`${base}/bank-deposits`);
  const meters = useApiQuery<Schemas["Worksheet"]>(`${base}/readings`);
  const customers = useApiQuery<Schemas["CreditCustomerListItem"][]>("/credit-customers");
  const customer = (id: string) => customers.data?.find((row) => row.id === id)?.name ?? "Unknown customer";
  const doubtful = (meters.data?.lines ?? []).filter((line) => line.reading?.requires_review && !line.reading.reviewed_at).length;

  return (
    <Card className="py-1 sm:py-1">
      <Section
        title="Oil and other sales"
        query={shop}
        count={(page) => page.items.filter(isLive).length}
        total={(page) => page.total}
        truncated={(page) => (page.truncated ? page.items.length : 0)}
        flag={offPrice ? <Pill kind="review">{offPrice} at another price</Pill> : null}
      >
        {(page) =>
          page.items.map((row) => (
            <EntryRow
              key={row.id}
              title={saleName(row)}
              detail={[salePricing(row), row.credit_sale_id ? "on udhaar" : null, pricedDifferently(row) ? `normal price ${format(row.list_price)}: ${row.price_reason ?? ""}` : null]}
              amount={row.amount}
              badge={<ReversalBadge row={row} />}
            />
          ))
        }
      </Section>
      {bills.isError || (bills.data && paidHere(bills.data).length) ? (
        <Section title="Lube stock bought from the locker" query={bills} count={(page) => paidHere(page).filter(isLive).length}>
          {(page) =>
            paidHere(page).map((bill) => (
              <EntryRow
                key={bill.id}
                title={bill.supplier}
                detail={bill.lines.map((line) => `${productLabel({ name: line.product_name, pack_size: line.pack_size })} × ${line.quantity}`)}
                amount={bill.total}
                attachmentId={bill.attachment_id}
                badge={<ReversalBadge row={bill} />}
              />
            ))
          }
        </Section>
      ) : null}
      <Section title="Expenses" query={expenses} count={(page) => page.items.filter(isLive).length} total={(page) => page.total} truncated={(page) => (page.truncated ? page.items.length : 0)}>
        {(page) =>
          page.items.map((row) => (
            <EntryRow key={row.id} title={row.description} detail={[row.category_code, row.paid_to, MODE[row.mode]]} amount={row.amount} attachmentId={row.attachment_id} badge={<ReversalBadge row={row} />} />
          ))
        }
      </Section>
      <Section title="Udhaar given" query={sales} count={(page) => page.items.filter(isLive).length} total={(page) => page.total} truncated={(page) => (page.truncated ? page.items.length : 0)}>
        {(page) =>
          page.items.map((row) => (
            <EntryRow
              key={row.id}
              title={customer(row.credit_customer_id)}
              detail={[row.vehicle_number, ...row.product_lines.map((line) => `${saleName(line)} × ${line.quantity}`), row.limit_override_reason ? `over the limit: ${row.limit_override_reason}` : null]}
              amount={row.amount}
              attachmentId={row.attachment_id}
              badge={<ReversalBadge row={row} />}
            />
          ))
        }
      </Section>
      <Section title="Udhaar repaid" query={repayments} count={(page) => page.items.filter(isLive).length} total={(page) => page.total} truncated={(page) => (page.truncated ? page.items.length : 0)}>
        {(page) =>
          page.items.map((row) => (
            <EntryRow key={row.id} title={customer(row.credit_customer_id)} detail={[MODE[row.mode]]} amount={row.amount} attachmentId={row.attachment_id} badge={<ReversalBadge row={row} />} />
          ))
        }
      </Section>
      <Section title="Bank deposits" query={deposits} count={(page) => page.items.filter(isLive).length} total={(page) => page.total} truncated={(page) => (page.truncated ? page.items.length : 0)}>
        {(page) =>
          page.items.map((row) => (
            <EntryRow key={row.id} title={row.bank_reference ?? "Deposit"} amount={row.amount} attachmentId={row.attachment_id} badge={<ReversalBadge row={row} />} />
          ))
        }
      </Section>
      <Section
        title="Meter readings"
        query={meters}
        count={(page) => page.lines.filter((line) => line.reading).length}
        flag={doubtful ? <Pill kind="review">{doubtful} to check</Pill> : null}
      >
        {(page) => (
          <>
            {page.lines.map((line) => (
              <ListRow
                key={line.nozzle_id}
                label={line.nozzle_label}
                detail={
                  line.reading ? (
                    <>
                      {reading(line.reading.opening_reading)} to {reading(line.reading.closing_reading, { absent: "no closing" })}
                      {line.reading.requires_review && !line.reading.reviewed_at ? <span className="block text-warning">{line.reading.review_note ?? line.reading.opening_variance_reason ?? "Flagged for review."}</span> : null}
                    </>
                  ) : (
                    "no reading"
                  )
                }
                value={line.reading?.quantity_sold ? quantity(line.reading.quantity_sold, line.unit_of_measure) : null}
              />
            ))}
            {doubtful ? (
              <div className="py-3">
                <Button size="sm" onClick={() => navigate(`${base}/readings`)}>
                  Review the readings
                </Button>
              </div>
            ) : null}
          </>
        )}
      </Section>
    </Card>
  );
}

/** One kind of entry: its count and the server's total on the row, its rows on a tap. */
function Section<T>({
  title,
  query,
  count,
  total,
  truncated,
  flag = null,
  children,
}: {
  title: string;
  query: UseQueryResult<T | null>;
  count: (page: T) => number;
  total?: (page: T) => string;
  /** How many rows a capped list shows, or 0 when it is complete. */
  truncated?: (page: T) => number;
  flag?: ReactNode;
  children: (page: T) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const page = query.data;
  if (!page) {
    // A failed read is not an empty list (Phase 28 B5).
    return <ListRow label={title} value={<span className="t-absent">{query.isError ? "not loaded" : "…"}</span>} />;
  }
  const rows = count(page);
  const shown = truncated?.(page) ?? 0;
  if (!rows && !flag && (!total || isZero(total(page)))) return <ListRow label={title} value={<span className="text-ink-muted">none</span>} />;
  return (
    <div className="border-b border-hairline last:border-b-0">
      <button type="button" aria-expanded={open} onClick={() => setOpen((value) => !value)} className="pressable flex min-h-12 w-full items-center gap-3 py-3 text-left">
        <span className="grow text-body text-ink">
          {title} <span className="text-footnote text-ink-muted">({rows})</span>
        </span>
        {flag}
        {total ? (
          <span className="text-body text-ink">
            <Amount value={total(page)} />
          </span>
        ) : null}
        <CaretDownIcon size={16} className={`shrink-0 text-ink-faint transition-transform ${open ? "rotate-180" : ""}`} aria-hidden />
      </button>
      {open ? (
        <div className="mb-3 rounded-[var(--radius-control)] bg-surface-sunken px-3.5">
          {children(page)}
          {shown ? (
            <div className="py-3">
              <TruncationNotice count={shown} />
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function EntryRow({
  title,
  detail = [],
  amount,
  attachmentId,
  badge,
}: {
  title: string;
  detail?: (string | null | undefined)[];
  amount: string;
  attachmentId?: string | null;
  badge?: ReactNode;
}) {
  const line = detail.filter(Boolean).join(" · ");
  return (
    <div className="flex items-center justify-between gap-3 border-b border-hairline py-2.5 last:border-b-0">
      <div className="min-w-0">
        <p className="text-callout text-ink">{title}</p>
        {line ? <p className="text-footnote text-ink-muted">{line}</p> : null}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {badge}
        <span className="text-callout text-ink">
          <Amount value={amount} />
        </span>
        <ReceiptButton attachmentId={attachmentId} label="Receipt" />
      </div>
    </div>
  );
}
