/* Oil and other sales: the money no meter counts (CLAUDE.md §5.2, §6.4, §6.12).
 *
 * A ₹400 bottle of oil is in the salesman's hand and not in the meter-derived figure, but it IS
 * in the cash he counts into the locker. Without this row he shows a ₹400 surplus every day he
 * sells one. It is added to SALES, never to the cash side, so the arithmetic is right however it was
 * paid. That is why this form never asks how it was paid.
 *
 * ## Two kinds of row (Phase 33)
 *
 * A product line is a count of packs at a price. "Something else" is an amount and a note, for work
 * with no stock behind it. An outlet with no products yet sees only the second.
 *
 * ## Oil on udhaar is not recorded here
 *
 * It goes on the slip, which records both sides at once. The line then shows here, because the
 * bottle left the shelf, but it is cancelled with its slip and never alone.
 */

import { useState } from "react";
import { useParams } from "react-router";
import { api } from "../api/client";
import { useApiQuery, useRefreshApi, useServerTotal } from "../api/queries";
import { useSubmission } from "../api/submission";
import type { Schemas } from "../api/types";
import { ScreenTitle } from "../app/chrome";
import { useGo } from "../app/navigation";
import { useSession } from "../app/session";
import { format } from "../lib/money";
import { type Basket, basketProblem, linesOf, packs, pricedDifferently, productLabel, saleName, salePricing } from "../lib/products";
import { satisfies } from "../lib/roles";
import { reportFailure } from "../ui/feedback";
import { TextField, useForm } from "../ui/form";
import { Button, ErrorCard, Pill, Skeleton } from "../ui/primitives";
import { ProductPicker } from "../ui/ProductPicker";
import { isLive, ReversalBadge, ReversalForm } from "../ui/reversal";
import { Sheet } from "../ui/Sheet";
import { Stepper } from "../ui/Stepper";
import { notify } from "../ui/toast";
import { MoneyRowCard, ShiftRowsFrame } from "./shiftRows";

type Sale = Schemas["NonFuelSaleResponse"];
type Product = Schemas["ProductResponse"];
type Action = { kind: "add" } | { kind: "edit"; sale: Sale } | { kind: "reverse"; sale: Sale };

const TITLE = "Oil and other sales";

export function NonFuelSalesScreen() {
  const { shiftId = "" } = useParams();
  const { me } = useSession();
  const page = useApiQuery<Schemas["NonFuelSalePage"]>(`/shifts/${shiftId}/non-fuel-sales`);
  const shift = useApiQuery<Schemas["ShiftResponse"]>(`/shifts/${shiftId}`);
  // Priced for the shift's day, not today's: the register is typed up after the fact (§4.7).
  const products = useApiQuery<Product[]>("/products", { on: shift.data?.business_date }, { enabled: Boolean(shift.data) });
  const [action, setAction] = useState<Action | null>(null);

  const failed = page.error ?? shift.error ?? products.error;
  if (failed) {
    return (
      <>
        <ScreenTitle title={TITLE} />
        <ErrorCard error={failed} onRetry={() => void Promise.all([page.refetch(), shift.refetch(), products.refetch()])} />
      </>
    );
  }
  if (!page.data || !shift.data || !products.data) {
    return (
      <>
        <ScreenTitle title={TITLE} />
        <Skeleton rows={3} />
      </>
    );
  }
  const editable = shift.data.status === "open";

  return (
    <>
      <ShiftRowsFrame
        title={TITLE}
        shift={shift.data}
        totalLabel="Total this shift"
        total={page.data.total}
        explanation="Added to sales, not to cash. However it was paid, the collections already record that."
        onAdd={() => setAction({ kind: "add" })}
        emptyText="Nothing recorded. If a bottle of oil sold, it belongs here. Otherwise the salesman shows a surplus that is not real."
        count={page.data.items.length}
        truncated={page.data.truncated}
      >
        {page.data.items.map((sale) => (
          <MoneyRowCard
            key={sale.id}
            title={saleName(sale)}
            caption={salePricing(sale)}
            amount={sale.amount}
            badges={
              <>
                {sale.credit_sale_id ? <Pill>on udhaar</Pill> : null}
                <ReversalBadge row={sale} />
              </>
            }
            notes={
              <>
                {pricedDifferently(sale) ? (
                  <p className="mt-2 text-footnote text-ink-muted">
                    Normal price {format(sale.list_price)}. {sale.price_reason}
                  </p>
                ) : null}
                {sale.reversal_reason ? <p className="mt-2 text-footnote text-ink-muted">Reason: {sale.reversal_reason}</p> : null}
                {sale.credit_sale_id && isLive(sale) && !editable ? (
                  <p className="mt-2 text-footnote text-ink-muted">To cancel this, reverse its udhaar slip.</p>
                ) : null}
              </>
            }
            actions={
              isLive(sale) ? (
                <>
                  {editable ? (
                    <Button size="sm" onClick={() => setAction({ kind: "edit", sale })}>
                      Edit
                    </Button>
                  ) : null}
                  {satisfies(me.role, "manager") && !sale.credit_sale_id ? (
                    <Button size="sm" variant="danger" onClick={() => setAction({ kind: "reverse", sale })}>
                      Reverse
                    </Button>
                  ) : null}
                </>
              ) : null
            }
          />
        ))}
      </ShiftRowsFrame>

      <Sheet
        open={action !== null}
        onClose={() => setAction(null)}
        title={action?.kind === "reverse" ? "Reverse this sale" : action?.kind === "edit" ? "Edit this sale" : "What sold"}
      >
        {action?.kind === "add" ? <AddForm shiftId={shiftId} products={products.data} onDone={() => setAction(null)} /> : null}
        {action?.kind === "edit" ? (
          action.sale.product_id ? (
            <EditProductForm shiftId={shiftId} sale={action.sale} onDone={() => setAction(null)} />
          ) : (
            <OtherForm shiftId={shiftId} existing={action.sale} onDone={() => setAction(null)} />
          )
        ) : null}
        {action?.kind === "reverse" ? <ReverseForm shiftId={shiftId} sale={action.sale} onDone={() => setAction(null)} /> : null}
      </Sheet>
    </>
  );
}

/* --- recording ------------------------------------------------------------------------------ */

function AddForm({ shiftId, products, onDone }: { shiftId: string; products: Product[]; onDone: () => void }) {
  const navigate = useGo();
  const { me } = useSession();
  const [other, setOther] = useState(products.length === 0);

  if (other) {
    return (
      <div className="flex flex-col gap-4">
        <OtherForm shiftId={shiftId} existing={null} onDone={onDone} />
        {products.length ? (
          <Button variant="plain" onClick={() => setOther(false)}>
            Back to products
          </Button>
        ) : (
          <p className="text-footnote text-ink-muted">
            To record oil by the bottle, {satisfies(me.role, "admin") ? "add your products under Admin, Products." : "ask an admin to add the products you sell."}
          </p>
        )}
      </div>
    );
  }
  return (
    <ProductsForm
      shiftId={shiftId}
      products={products}
      onDone={onDone}
      onOther={() => setOther(true)}
      onUdhaar={() => navigate(`/shifts/${shiftId}/credit-sales?add=oil`)}
    />
  );
}

function ProductsForm({
  shiftId,
  products,
  onDone,
  onOther,
  onUdhaar,
}: {
  shiftId: string;
  products: Product[];
  onDone: () => void;
  onOther: () => void;
  onUdhaar: () => void;
}) {
  const submission = useSubmission("POST", `/shifts/${shiftId}/product-sales`);
  const refresh = useRefreshApi();
  const [basket, setBasket] = useState<Basket>({});
  const [problem, setProblem] = useState<ReturnType<typeof basketProblem>>(null);
  const [busy, setBusy] = useState(false);
  const lines = linesOf(basket);
  const ready = lines.length > 0 && basketProblem(basket) === null;
  const sum = useServerTotal<Schemas["ProductSaleTotals"]>(`/shifts/${shiftId}/product-sales/preview`, ready ? { lines } : null);

  async function submit() {
    const wrong = basketProblem(basket);
    setProblem(wrong);
    if (wrong) return;
    setBusy(true);
    try {
      const saved = await submission.run<Schemas["ProductSaleBatch"]>({ lines });
      onDone();
      notify.success(`Recorded ${format(saved.total)}.`);
      await refresh();
    } catch (error) {
      reportFailure(error, undefined, () => void submit());
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <ProductPicker
        products={products}
        basket={basket}
        problem={problem}
        onChange={(next) => {
          setProblem(null);
          setBasket(next);
        }}
      />
      <Button variant="primary" block disabled={busy || !lines.length} onClick={() => void submit()}>
        {busy ? "Saving…" : sum ? `Save ${format(sum.total)}` : "Save"}
      </Button>
      <div className="flex flex-col gap-2 border-t border-hairline pt-4">
        <Button block onClick={onUdhaar}>
          Sold on udhaar
        </Button>
        <Button block onClick={onOther}>
          Something else, by amount
        </Button>
        <p className="text-footnote text-ink-muted">Oil given on udhaar goes on the customer's slip, with its receipt. It is recorded once, there.</p>
      </div>
    </div>
  );
}

function OtherForm({ shiftId, existing, onDone }: { shiftId: string; existing: Sale | null; onDone: () => void }) {
  const submission = useSubmission("POST", `/shifts/${shiftId}/non-fuel-sales`);
  const refresh = useRefreshApi();
  const form = useForm({ amount: existing?.amount ?? "", description: existing?.description ?? "" });
  const [busy, setBusy] = useState(false);

  async function submit() {
    form.clearErrors();
    setBusy(true);
    try {
      if (existing) {
        const changes = form.changes();
        if (Object.keys(changes).length === 0) return onDone();
        await api.patch(`/shifts/${shiftId}/non-fuel-sales/${existing.id}`, changes);
      } else {
        const body: Schemas["NonFuelSaleCreate"] = { amount: form.values.amount };
        if (form.values.description) body.description = form.values.description;
        await submission.run(body);
      }
      onDone();
      notify.success(existing ? "Updated." : "Recorded.");
      await refresh();
    } catch (error) {
      reportFailure(error, form, () => void submit());
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <TextField form={form} name="amount" label="Amount" inputMode="decimal" required />
      <TextField form={form} name="description" label="What it was for (optional)" hint="For anything with no stock behind it, such as a puncture repair." />
      <Button variant="primary" block disabled={busy} onClick={() => void submit()}>
        {busy ? "Saving…" : existing ? "Save" : "Record sale"}
      </Button>
    </div>
  );
}

/* --- correcting ----------------------------------------------------------------------------- */

function EditProductForm({ shiftId, sale, onDone }: { shiftId: string; sale: Sale; onDone: () => void }) {
  const refresh = useRefreshApi();
  const id = sale.product_id as string;
  const wasRepriced = pricedDifferently(sale);
  const [basket, setBasket] = useState<Basket>({
    [id]: { quantity: String(sale.quantity ?? ""), repriced: wasRepriced, unit_price: wasRepriced ? (sale.unit_price ?? "") : "", price_reason: sale.price_reason ?? "" },
  });
  const [problem, setProblem] = useState<ReturnType<typeof basketProblem>>(null);
  const [busy, setBusy] = useState(false);
  // The price it was sold against stays the one recorded, whatever the price list says now.
  const product: Product = { id, name: sale.product_name ?? "", pack_size: sale.pack_size ?? "", low_stock_level: null, is_active: true, price: sale.list_price ?? null };
  const [line] = linesOf(basket);

  async function submit() {
    const wrong = basketProblem(basket) ?? (line ? null : { product_id: id, message: "At least one pack. If none sold, reverse this sale instead." });
    setProblem(wrong);
    if (wrong || !line) return;
    const body: Schemas["ProductSaleUpdate"] = { quantity: line.quantity };
    if (line.unit_price) Object.assign(body, { unit_price: line.unit_price, price_reason: line.price_reason });
    else if (wasRepriced && sale.list_price) body.unit_price = sale.list_price;
    setBusy(true);
    try {
      await api.patch(`/shifts/${shiftId}/product-sales/${sale.id}`, body);
      onDone();
      notify.success(sale.credit_sale_id ? "Updated. The udhaar slip's total moved with it." : "Updated.");
      await refresh();
    } catch (error) {
      reportFailure(error);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <ProductPicker products={[product]} basket={basket} onChange={setBasket} problem={problem} />
      {sale.credit_sale_id ? <p className="text-footnote text-ink-muted">This is on an udhaar slip. Changing it changes what the customer owes.</p> : null}
      <Button variant="primary" block disabled={busy} onClick={() => void submit()}>
        {busy ? "Saving…" : "Save"}
      </Button>
    </div>
  );
}

function ReverseForm({ shiftId, sale, onDone }: { shiftId: string; sale: Sale; onDone: () => void }) {
  const [count, setCount] = useState("");
  if (!sale.product_id) {
    return (
      <ReversalForm
        path={`/shifts/${shiftId}/non-fuel-sales/${sale.id}/reversals`}
        amount={sale.amount}
        description={saleName(sale)}
        replacementText={{ name: "replacement_description", label: "Corrected note (optional)", value: sale.description }}
        onDone={onDone}
      />
    );
  }
  const label = productLabel({ name: sale.product_name ?? "", pack_size: sale.pack_size ?? "" });
  return (
    <ReversalForm
      path={`/shifts/${shiftId}/product-sales/${sale.id}/reversals`}
      amount={sale.amount}
      description={`${label}, ${salePricing(sale)}`}
      correction={{
        fields: (
          <div className="flex items-center justify-between gap-3">
            <div>
              <p className="text-body text-ink">How many really sold?</p>
              <p className="text-footnote text-ink-muted">Leave blank if none did. The price stays the same.</p>
            </div>
            <Stepper label={label} value={count} onChange={setCount} />
          </div>
        ),
        body: () => {
          if (!count.trim()) return null;
          const right = packs(count);
          return right ? { replacement_quantity: right } : "Type how many really sold, in whole packs, or leave it blank.";
        },
      }}
      onDone={onDone}
    />
  );
}
