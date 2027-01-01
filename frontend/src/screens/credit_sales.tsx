/* Udhaar issued (CLAUDE.md §5.2, §6.6). Rebuilt in Phase 23 from credit_sales.js.
 *
 * ## The receipt is not optional here
 *
 * `credit_sales.attachment_id` is NOT NULL at the database ("a client can bypass JavaScript, but
 * not a database constraint"). Save stays disabled until a receipt has actually uploaded -- not
 * as enforcement, which is the server's, but because filling in a whole form and then meeting a
 * 422 is a bad way to learn a rule that was never going to bend.
 *
 * ## The credit limit
 *
 * `outstanding + amount > credit_limit` is refused with 409 by the SERVER; this screen never
 * computes it, and never reads a null limit as zero (§6.6). An admin may override with a reason
 * that lands on the row as well as the audit log; anyone else supplying one is 403.
 *
 * ## A run of slips, not one sale (Phase 31)
 *
 * The day's udhaar is typed in one sitting (§4.7), so "Save and add next" keeps the sheet open and
 * starts the next sale. It does so by mounting a NEW form (`key={entry}` below), never by clearing
 * the old one: one mounted form is one submission with one Idempotency-Key (api/submission.ts), and
 * two sales under one key would replay the first and lose the second. Nothing carries over except
 * whether the extra fields were open -- a customer or a receipt left behind from the last slip is
 * a debt on the wrong person.
 *
 * ## Oil on the same slip (Phase 33)
 *
 * "Add oil" puts packs on the slip, and the server writes the udhaar and the sale together. Typing
 * the two separately is how a salesman came to look ₹500 over. The amount box is then only the part
 * that is not a product, and the slip's total is asked for rather than added up here (§14).
 *
 * ## The customer list is the lean one, for every role
 *
 * `GET /credit-customers` returns names and vehicles only -- no phone, no limit, no balance --
 * and a deactivated customer refuses a NEW sale (409 CREDIT_CUSTOMER_INACTIVE) but still accepts
 * a repayment (§5.1). So inactive customers are absent here and present on the repayment screen.
 */

import { useState } from "react";
import { useParams, useSearchParams } from "react-router";
import { api } from "../api/client";
import { useApiQuery, useRefreshApi, useServerTotal } from "../api/queries";
import { CaretDownIcon } from "@phosphor-icons/react";
import { useSubmission } from "../api/submission";
import type { Schemas } from "../api/types";
import { ScreenTitle } from "../app/chrome";
import { useSession } from "../app/session";
import { compareMoney, format, isZero, quantity } from "../lib/money";
import { type Basket, basketProblem, linesOf, saleName } from "../lib/products";
import { satisfies } from "../lib/roles";
import { CustomerSearch } from "../ui/CustomerSearch";
import { reportFailure } from "../ui/feedback";
import { CONTROL, SelectField, TextField, useForm } from "../ui/form";
import { Button, ErrorCard, ListRow, Notice, Pill, Skeleton } from "../ui/primitives";
import { ProductPicker } from "../ui/ProductPicker";
import { ReceiptButton } from "../ui/receipt";
import { ReceiptUpload, UPLOADING_REASON } from "../ui/ReceiptUpload";
import { isLive, ReversalBadge, ReversalForm } from "../ui/reversal";
import { Sheet } from "../ui/Sheet";
import { notify } from "../ui/toast";
import { ApiError, explain } from "../api/client";
import { MoneyRowCard, ShiftRowsFrame } from "./shiftRows";

type Sale = Schemas["CreditSaleResponse"];
type Customer = Schemas["CreditCustomerListItem"];
type FuelType = Schemas["FuelTypeResponse"];
type Product = Schemas["ProductResponse"];
const DISCLOSURE = "pressable flex min-h-11 items-center gap-1.5 self-start text-callout font-medium text-accent";

type Action = { kind: "edit"; sale: Sale | null } | { kind: "reverse"; sale: Sale };

export function CreditSalesScreen() {
  const { shiftId = "" } = useParams();
  const { me } = useSession();
  const page = useApiQuery<Schemas["CreditSalePage"]>(`/shifts/${shiftId}/credit-sales`);
  const shift = useApiQuery<Schemas["ShiftResponse"]>(`/shifts/${shiftId}`);
  const customers = useApiQuery<Customer[]>("/credit-customers");
  const fuelTypes = useApiQuery<FuelType[]>("/fuel-types");
  // A salesman types udhaar whether or not the shop sells oil, so these never hold up the screen.
  const products = useApiQuery<Product[]>("/products", { on: shift.data?.business_date }, { enabled: Boolean(shift.data) });
  // "Sold on udhaar" on the oil screen lands here with the form open and the oil showing.
  const [params, setParams] = useSearchParams();
  const fromOil = params.get("add") === "oil";
  const [action, setAction] = useState<Action | null>(fromOil ? { kind: "edit", sale: null } : null);
  const [oil, setOil] = useState(fromOil);
  const [entry, setEntry] = useState(0);
  const [lastSaved, setLastSaved] = useState<string | null>(null);
  const [details, setDetails] = useState(false);

  const queries = [page, shift, customers, fuelTypes];
  if (queries.some((query) => query.isPending)) {
    return (
      <>
        <ScreenTitle title="Credit sales" />
        <Skeleton rows={3} />
      </>
    );
  }
  if (!page.data || !shift.data || !customers.data || !fuelTypes.data) {
    return (
      <>
        <ScreenTitle title="Credit sales" />
        <ErrorCard
          error={queries.find((query) => query.error)?.error}
          onRetry={() => void Promise.all(queries.map((query) => query.refetch()))}
        />
      </>
    );
  }

  const editable = shift.data.status === "open";
  const close = () => {
    setAction(null);
    if (fromOil) setParams({}, { replace: true }); // so going back does not open it again
  };
  const customerName = (id: string) => customers.data?.find((customer) => customer.id === id)?.name ?? "Unknown customer";

  return (
    <>
      <ShiftRowsFrame
        title="Credit sales"
        shift={shift.data}
        totalLabel="Udhaar issued this shift"
        total={page.data.total}
        explanation="Subtracted from what the salesman should be holding: the fuel left, the cash did not."
        onAdd={() => {
          setLastSaved(null);
          setEntry((count) => count + 1);
          setAction({ kind: "edit", sale: null });
        }}
        emptyText="No credit sales recorded for this shift."
        count={page.data.items.length}
        truncated={page.data.truncated}
      >
        {page.data.items.map((sale) => {
          const fuel = fuelTypes.data?.find((type) => type.id === sale.fuel_type_id);
          return (
            <MoneyRowCard
              key={sale.id}
              title={customerName(sale.credit_customer_id)}
              caption={[
                fuel?.code,
                // §4.5: the unit comes from the fuel type; a CBG udhaar is in kilograms.
                sale.quantity !== null && fuel ? quantity(sale.quantity, fuel.unit_of_measure) : null,
                sale.vehicle_number,
                ...sale.product_lines.map((line) => `${saleName(line)} × ${line.quantity}`),
              ]
                .filter(Boolean)
                .join(" · ")}
              amount={sale.amount}
              badges={<ReversalBadge row={sale} />}
              notes={
                <>
                  {sale.limit_override_reason ? (
                    <div className="mt-2 flex flex-col items-start gap-1">
                      <Pill kind="review">limit overridden</Pill>
                      <p className="text-footnote text-ink-muted">{sale.limit_override_reason}</p>
                    </div>
                  ) : null}
                  {sale.reversal_reason ? <p className="mt-2 text-footnote text-ink-muted">Reason: {sale.reversal_reason}</p> : null}
                </>
              }
              actions={
                <>
                  <ReceiptButton attachmentId={sale.attachment_id} />
                  {editable && isLive(sale) ? (
                    <Button size="sm" onClick={() => setAction({ kind: "edit", sale })}>
                      Edit
                    </Button>
                  ) : null}
                  {isLive(sale) && satisfies(me.role, "manager") ? (
                    <Button size="sm" variant="danger" onClick={() => setAction({ kind: "reverse", sale })}>
                      Reverse
                    </Button>
                  ) : null}
                </>
              }
            />
          );
        })}
      </ShiftRowsFrame>

      <Sheet
        open={action !== null}
        onClose={close}
        title={action?.kind === "reverse" ? "Reverse credit sale" : action?.sale ? "Edit credit sale" : "Record udhaar"}
      >
        {action?.kind === "edit" ? (
          <SaleForm
            key={action.sale?.id ?? entry}
            shiftId={shiftId}
            existing={action.sale}
            customers={customers.data}
            fuelTypes={fuelTypes.data}
            products={products.data ?? []}
            productsFailed={products.isError}
            oil={oil}
            onOil={setOil}
            lastSaved={lastSaved}
            details={details}
            onDetails={setDetails}
            onDone={close}
            onNext={(saved) => {
              setLastSaved(saved);
              setEntry((count) => count + 1);
            }}
          />
        ) : null}
        {action?.kind === "reverse" ? (
          <ReverseSlip
            shiftId={shiftId}
            sale={action.sale}
            customer={customerName(action.sale.credit_customer_id)}
            products={products.data ?? []}
            onDone={close}
          />
        ) : null}
      </Sheet>
    </>
  );
}

/** Reversing a slip takes its oil with it. One with oil on it is re-recorded as a slip, not as one
 * amount: silence about the oil could mean "the same" or "none" (REPLACEMENT_NEEDS_PRODUCT_LINES). */
function ReverseSlip({ shiftId, sale, customer, products, onDone }: { shiftId: string; sale: Sale; customer: string; products: Product[]; onDone: () => void }) {
  const [again, setAgain] = useState(false);
  const [amount, setAmount] = useState(isZero(sale.other_amount) ? "" : sale.other_amount);
  const [basket, setBasket] = useState<Basket>(() =>
    Object.fromEntries(
      sale.product_lines.map((line) => {
        const repriced = compareMoney(line.unit_price ?? "0", line.list_price ?? "0") !== 0;
        return [line.product_id, { quantity: String(line.quantity), repriced, unit_price: repriced ? (line.unit_price ?? "") : "", price_reason: line.price_reason ?? "" }];
      }),
    ),
  );
  // A product retired since is still on this slip, and has to be there to be corrected.
  const known = new Set(products.map((product) => product.id));
  const retired = sale.product_lines
    .filter((line) => line.product_id && !known.has(line.product_id))
    .map((line): Product => ({ id: line.product_id as string, name: line.product_name ?? "", pack_size: line.pack_size ?? "", low_stock_level: null, is_active: false, price: line.list_price ?? null }));
  const problem = basketProblem(basket);

  return (
    <ReversalForm
      path={`/shifts/${shiftId}/credit-sales/${sale.id}/reversals`}
      amount={sale.amount}
      // §6.11 / §5.3: no receipt is asked for; the reversal inherits the original's.
      description={`${customer}. The receipt carries over, no re-upload needed.`}
      correction={
        sale.product_lines.length
          ? {
              fields: again ? (
                <div className="flex flex-col gap-4 rounded-[var(--radius-control)] bg-surface-sunken px-4 py-3">
                  <div className="flex flex-col gap-1.5">
                    <label htmlFor="corrected-amount" className="text-footnote font-medium text-ink-muted">
                      Fuel and anything else (leave blank if it was only oil)
                    </label>
                    <input id="corrected-amount" className={`${CONTROL} tabular`} inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} />
                  </div>
                  <ProductPicker products={[...retired, ...products]} basket={basket} onChange={setBasket} problem={problem} />
                  <Button size="sm" variant="plain" onClick={() => setAgain(false)}>
                    Just cancel it
                  </Button>
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  <p className="text-footnote text-ink-muted">This cancels the udhaar and its oil together, and the oil goes back on the shelf.</p>
                  <Button block onClick={() => setAgain(true)}>
                    Record it again, corrected
                  </Button>
                </div>
              ),
              body: () => {
                if (!again) return null;
                if (problem) return problem.message;
                const lines = linesOf(basket);
                if (!lines.length && !amount.trim()) return "The corrected slip is empty. Choose “Just cancel it” instead.";
                return { replacement_product_lines: lines, ...(amount.trim() ? { replacement_amount: amount.trim() } : {}) };
              },
            }
          : undefined
      }
      onDone={onDone}
    />
  );
}

function SaleForm({
  shiftId,
  existing,
  customers,
  fuelTypes,
  products,
  productsFailed,
  oil,
  onOil,
  lastSaved,
  details,
  onDetails,
  onDone,
  onNext,
}: {
  shiftId: string;
  existing: Sale | null;
  customers: Customer[];
  fuelTypes: FuelType[];
  products: Product[];
  productsFailed: boolean;
  /** Whether the oil is showing. Like `details`, held by the screen so it lasts the whole run. */
  oil: boolean;
  onOil: (open: boolean) => void;
  /** The sale saved just before this one in the same run, in words. */
  lastSaved: string | null;
  /** Whether the rarely used fields are showing. Held by the screen, so it lasts the whole run. */
  details: boolean;
  onDetails: (open: boolean) => void;
  onDone: () => void;
  /** Saved, and another is wanted: the screen mounts a fresh form. */
  onNext: (saved: string) => void;
}) {
  const { me } = useSession();
  const isAdmin = satisfies(me.role, "admin");
  const submission = useSubmission("POST", `/shifts/${shiftId}/credit-sales`);
  const refresh = useRefreshApi();
  const form = useForm({
    credit_customer_id: existing?.credit_customer_id ?? "",
    // The part that is not a product: on a slip with oil, the oil is corrected on its own line.
    amount: existing && !isZero(existing.other_amount) ? existing.other_amount : "",
    fuel_type_id: existing?.fuel_type_id ?? "",
    quantity: existing?.quantity ?? "",
    vehicle_number: existing?.vehicle_number ?? "",
    limit_override_reason: "",
  });
  const [attachmentId, setAttachmentId] = useState<string | null>(existing?.attachment_id ?? null);
  const [uploading, setUploading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [overLimit, setOverLimit] = useState(false);
  const [basket, setBasket] = useState<Basket>({});
  const [problem, setProblem] = useState<ReturnType<typeof basketProblem>>(null);
  const lines = oil && !existing ? linesOf(basket) : [];
  const amount = form.values.amount.trim();
  const slip = useServerTotal<Schemas["ProductSaleTotals"]>(
    `/shifts/${shiftId}/product-sales/preview`,
    lines.length && basketProblem(basket) === null && /^(\d+(\.\d{1,2})?)?$/.test(amount) ? { lines, ...(amount ? { other_amount: amount } : {}) } : null,
  );

  async function submit(next = false) {
    form.clearErrors();
    const values = form.values;
    if (!existing && !values.credit_customer_id) return form.setError("credit_customer_id", "Choose a customer.");
    if (oil && !existing) {
      const wrong = basketProblem(basket);
      setProblem(wrong);
      if (wrong) return;
    }
    if (!existing && !values.amount && !lines.length) return form.setError("amount", products.length ? "Type the amount, or add the oil that was sold." : "Type the amount.");
    if (values.quantity && !values.fuel_type_id) {
      onDetails(true);
      return form.setError("quantity", "A quantity needs a fuel type: a measure with no unit is meaningless.");
    }

    setBusy(true);
    try {
      let recorded = values.amount;
      if (existing) {
        // CreditSaleUpdate takes amount, quantity and vehicle number only. On this router an
        // explicit null CLEARS quantity and vehicle_number, so only edited fields are sent.
        const all = form.changes();
        const changes: Record<string, unknown> = {};
        for (const key of ["amount", "quantity", "vehicle_number"] as const) {
          if (key in all) changes[key] = all[key];
        }
        if (Object.keys(changes).length === 0) return onDone();
        await api.patch(`/shifts/${shiftId}/credit-sales/${existing.id}`, changes);
      } else {
        const body: Schemas["CreditSaleCreate"] = {
          credit_customer_id: values.credit_customer_id,
          attachment_id: attachmentId ?? "",
        };
        if (values.amount) body.amount = values.amount;
        if (lines.length) body.product_lines = lines;
        if (values.fuel_type_id) body.fuel_type_id = values.fuel_type_id;
        if (values.quantity) body.quantity = values.quantity;
        if (values.vehicle_number) body.vehicle_number = values.vehicle_number;
        if (values.limit_override_reason) body.limit_override_reason = values.limit_override_reason;
        recorded = (await submission.run<Sale>(body)).amount;
      }
      if (next) {
        // Said inside the sheet, not in a toast: the eye is on the form for the next slip.
        const name = customers.find((customer) => customer.id === values.credit_customer_id)?.name ?? "the sale";
        onNext(`Saved ${name}, ${format(recorded)}.`);
      } else {
        onDone();
        notify.success(existing ? "Updated." : "Credit sale recorded.");
      }
      await refresh();
    } catch (error) {
      if (error instanceof ApiError && error.code === "CREDIT_LIMIT_EXCEEDED" && isAdmin) {
        setOverLimit(true);
        notify.error(explain(error), {
          requestId: error.requestId,
          detail: "As an admin you can override this by entering a reason.",
        });
      } else {
        // A field the server objects to must be on screen for its message to be.
        if (error instanceof ApiError && error.isValidation) onDetails(true);
        reportFailure(error, form, () => void submit(next));
      }
    } finally {
      setBusy(false);
    }
  }

  const needsReceipt = !existing && !attachmentId;
  const blocked = busy || uploading || needsReceipt;
  const reason = uploading ? UPLOADING_REASON : needsReceipt ? "A receipt is required before this can be saved." : undefined;
  const showDetails = existing !== null || details;

  return (
    <div className="flex flex-col gap-4">
      {lastSaved && !existing ? (
        <p role="status" className="rounded-[var(--radius-control)] bg-accent-tint px-3.5 py-2.5 text-callout text-ink">
          {lastSaved}
        </p>
      ) : null}
      {existing ? (
        <p className="text-body text-ink">
          {customers.find((customer) => customer.id === existing.credit_customer_id)?.name ?? "Unknown customer"}
        </p>
      ) : (
        <CustomerSearch
          id={form.idFor("credit_customer_id")}
          customers={customers}
          value={form.values.credit_customer_id}
          onChange={(id) => form.set("credit_customer_id", id)}
          error={form.errors.credit_customer_id}
          autoFocus={lastSaved !== null}
        />
      )}
      <TextField
        form={form}
        name="amount"
        label={lines.length || existing?.product_lines.length ? "Fuel and anything else" : "Amount"}
        inputMode="decimal"
        required={!lines.length}
        hint={lines.length ? "Leave blank if the slip is only for oil." : undefined}
      />
      {existing?.product_lines.length ? (
        <p className="text-footnote text-ink-muted">
          Also on this slip: {existing.product_lines.map((line) => `${saleName(line)} × ${line.quantity}`).join(", ")}, {format(existing.product_total)}. Change the oil under Oil and
          other sales, and this slip's total follows.
        </p>
      ) : null}
      {!existing && productsFailed ? <Notice>The products did not load, so oil cannot be added to this slip. Close this and open it again.</Notice> : null}
      {!existing && products.length ? (
        <div>
          <button type="button" aria-expanded={oil} onClick={() => onOil(!oil)} className={DISCLOSURE}>
            {oil ? "No oil on this slip" : "Add oil"}
            <CaretDownIcon size={14} className={`transition-transform ${oil ? "rotate-180" : ""}`} aria-hidden />
          </button>
          {oil ? (
            <ProductPicker
              products={products}
              basket={basket}
              problem={problem}
              onChange={(next) => {
                setProblem(null);
                setBasket(next);
              }}
            />
          ) : null}
          {lines.length ? (
            <div className="border-t border-hairline">
              <ListRow label="Slip total" value={slip ? format(slip.total) : "…"} strong />
            </div>
          ) : null}
        </div>
      ) : null}
      {existing ? (
        <p className="text-footnote text-ink-muted">The receipt cannot be changed. Correct this sale with a reversal instead.</p>
      ) : (
        <ReceiptUpload shiftId={shiftId} attachmentId={attachmentId} label="Receipt (required)" onUploaded={setAttachmentId} onUploading={setUploading} />
      )}

      {existing ? null : (
        <button
          type="button"
          aria-expanded={details}
          onClick={() => onDetails(!details)}
          className={DISCLOSURE}
        >
          {details ? "Fewer details" : "More details"}
          <CaretDownIcon size={14} className={`transition-transform ${details ? "rotate-180" : ""}`} aria-hidden />
        </button>
      )}
      {showDetails && !existing ? (
        <SelectField
          form={form}
          name="fuel_type_id"
          label="Fuel (optional)"
          options={[{ value: "", label: "Not recorded, or not a fuel sale" }, ...fuelTypes.map((type) => ({ value: type.id, label: type.display_name }))]}
        />
      ) : null}
      {showDetails ? (
        <>
          <TextField
            form={form}
            name="quantity"
            label="Quantity (optional)"
            inputMode="decimal"
            hint="Leave blank to record only the amount. A quantity needs a fuel type, because it needs a unit."
          />
          <TextField form={form} name="vehicle_number" label="Vehicle number (optional)" />
        </>
      ) : null}
      {/* §6.6: only an admin may override, and it is asked for when the limit is actually hit. */}
      {isAdmin && !existing && (overLimit || details) ? (
        <>
          {overLimit ? <Notice role="status">This sale takes the customer past their credit limit. Give a reason to allow it.</Notice> : null}
          <TextField
            form={form}
            name="limit_override_reason"
            label="Credit limit override reason (admin)"
            hint="Only if the sale needs to go past the customer's limit. It is stored on the sale."
          />
        </>
      ) : null}

      {existing ? (
        <Button variant="primary" block disabled={busy} onClick={() => void submit()}>
          {busy ? "Saving…" : "Save"}
        </Button>
      ) : (
        <div className="flex flex-col gap-2">
          <Button variant="primary" block disabled={blocked} onClick={() => void submit(true)}>
            {busy ? "Saving…" : "Save and add next"}
          </Button>
          <Button block disabled={blocked} reason={reason} onClick={() => void submit()}>
            Save and finish
          </Button>
        </div>
      )}
    </div>
  );
}
