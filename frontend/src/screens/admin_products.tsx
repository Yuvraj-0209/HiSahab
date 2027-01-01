/* Admin: the products the shop sells, and their dated prices (CLAUDE.md §5.2a).
 *
 * The pack size is fixed once created: it says what one unit was, and changing it would reinterpret
 * every sale and count. A different pack is a different product.
 *
 * A price runs from a date. The first one defaults to the last day entered rather than today,
 * because the register is typed up afterwards (§4.7) and a product priced from today cannot be sold
 * on the days still waiting to be typed.
 */

import { useState } from "react";
import { api } from "../api/client";
import { useApiQuery } from "../api/queries";
import type { Schemas } from "../api/types";
import { format } from "../lib/money";
import { packs, productLabel } from "../lib/products";
import { businessDate, todayAtOutlet } from "../lib/time";
import { CheckboxField, TextField, useForm } from "../ui/form";
import { Button, Empty, ErrorCard, ListRow, Skeleton } from "../ui/primitives";
import { Sheet } from "../ui/Sheet";
import { ActivePill, AddAction, AdminCard, AdminGrid, AdminList, Fields, SaveButton, useSave } from "./admin";

type Product = Schemas["ProductResponse"];
type Open = { kind: "new" } | { kind: "edit"; product: Product } | { kind: "price"; product: Product };

export function ProductsScreen() {
  const products = useApiQuery<Product[]>("/products", { include_inactive: true });
  const [open, setOpen] = useState<Open | null>(null);
  const close = () => setOpen(null);

  return (
    <>
      <AddAction onClick={() => setOpen({ kind: "new" })} />
      <AdminList title="Products" query={products}>
        {(rows) => (
          <div className="flex flex-col gap-3">
            <p className="text-footnote text-ink-muted">Oil, coolant and anything else sold in sealed packs. Each pack size is its own product, and a pack size never changes once saved.</p>
            {rows.length ? (
              <AdminGrid>
                {rows.map((product) => (
                  <AdminCard
                    key={product.id}
                    title={product.name}
                    caption={product.pack_size}
                    status={<ActivePill active={product.is_active} />}
                    onEdit={() => setOpen({ kind: "edit", product })}
                    extra={
                      <Button size="sm" block onClick={() => setOpen({ kind: "price", product })}>
                        Price
                      </Button>
                    }
                  >
                    <ListRow label="Selling price today" value={format(product.price, { absent: "none yet" })} />
                    <ListRow label="Warn when down to" value={product.low_stock_level === null ? <span className="t-absent">no warning</span> : `${product.low_stock_level}`} />
                  </AdminCard>
                ))}
              </AdminGrid>
            ) : (
              <Empty>No products yet. Add each oil and coolant you sell.</Empty>
            )}
          </div>
        )}
      </AdminList>
      <Sheet
        open={open !== null}
        onClose={close}
        title={open?.kind === "price" ? "Selling price" : open?.kind === "edit" ? "Edit product" : "New product"}
        subtitle={open && open.kind !== "new" ? productLabel(open.product) : undefined}
      >
        {open?.kind === "new" ? <NewProduct onDone={close} /> : null}
        {open?.kind === "edit" ? <EditProduct product={open.product} onDone={close} /> : null}
        {open?.kind === "price" ? <Prices product={open.product} onDone={close} /> : null}
      </Sheet>
    </>
  );
}

const LOW_HINT = "Optional. The stock list marks it low at this many packs or fewer.";

function NewProduct({ onDone }: { onDone: () => void }) {
  const latest = useApiQuery<Schemas["LatestShiftDate"]>("/shifts/latest-date");
  if (latest.isPending) return <Skeleton rows={2} />;
  return <NewProductForm from={latest.data?.business_date ?? todayAtOutlet()} onDone={onDone} />;
}

function NewProductForm({ from, onDone }: { from: string; onDone: () => void }) {
  const { busy, save } = useSave();
  const form = useForm({ name: "", pack_size: "", selling_price: "", effective_from: from, low_stock_level: "" });
  function submit() {
    const { low_stock_level, ...rest } = form.values;
    const low = low_stock_level.trim() ? packs(low_stock_level) : null;
    if (low_stock_level.trim() && low === null) return form.setError("low_stock_level", "Whole packs only.");
    const body: Schemas["ProductCreate"] = { ...rest, ...(low === null ? {} : { low_stock_level: low }) };
    void save(form, () => api.post("/products", body), onDone, "Product added.");
  }
  return (
    <Fields>
      <TextField form={form} name="name" label="Name" required placeholder="Engine oil 20W-40" />
      <TextField form={form} name="pack_size" label="Pack size" required placeholder="1 L" hint="Permanent. A different size is a different product." />
      <TextField form={form} name="selling_price" label="Selling price of one pack" inputMode="decimal" required />
      <TextField form={form} name="effective_from" label="Price applies from" type="date" required hint="Days before this cannot sell it. It starts at the last day entered, so days still to be typed are covered." />
      <TextField form={form} name="low_stock_level" label="Warn when down to" inputMode="numeric" hint={LOW_HINT} />
      <SaveButton busy={busy} creating onClick={submit} label="Add product" />
    </Fields>
  );
}

function EditProduct({ product, onDone }: { product: Product; onDone: () => void }) {
  const { busy, save } = useSave();
  const form = useForm({ name: product.name, low_stock_level: product.low_stock_level === null ? "" : String(product.low_stock_level), is_active: product.is_active });
  function submit() {
    const { name, low_stock_level, is_active } = form.changes();
    const body: Schemas["ProductUpdate"] = {};
    if (name !== undefined) body.name = name;
    if (is_active !== undefined) body.is_active = is_active;
    if (low_stock_level !== undefined) {
      const low = packs(low_stock_level);
      if (low_stock_level.trim() && low === null) return form.setError("low_stock_level", "Whole packs only.");
      body.low_stock_level = low; // null clears it: the box was emptied on purpose
    }
    if (!Object.keys(body).length) return onDone();
    void save(form, () => api.patch(`/products/${product.id}`, body), onDone);
  }
  return (
    <Fields>
      <TextField form={form} name="name" label="Name" required hint="For a spelling mistake. A different oil is a different product." />
      <TextField form={form} name="low_stock_level" label="Warn when down to" inputMode="numeric" hint={LOW_HINT} />
      <CheckboxField form={form} name="is_active" label="Active" hint="Switched off, it cannot be sold or counted. Its history keeps reading." />
      <SaveButton busy={busy} creating={false} onClick={submit} />
    </Fields>
  );
}

function Prices({ product, onDone }: { product: Product; onDone: () => void }) {
  const { busy, save } = useSave();
  const history = useApiQuery<Schemas["ProductPriceResponse"][]>(`/products/${product.id}/prices`);
  const form = useForm({ selling_price: "", effective_from: todayAtOutlet() });
  return (
    <Fields>
      <TextField form={form} name="selling_price" label="New price of one pack" inputMode="decimal" required />
      <TextField form={form} name="effective_from" label="Applies from" type="date" required hint="Sales already recorded keep the price they were sold at." />
      <SaveButton busy={busy} creating label="Save the price" onClick={() => void save(form, () => api.post(`/products/${product.id}/prices`, form.values satisfies Schemas["ProductPriceCreate"]), onDone, "Price saved.")} />
      {history.isError ? (
        <ErrorCard error={history.error} onRetry={() => void history.refetch()} />
      ) : (
        <div>
          {(history.data ?? []).map((price) => (
            <ListRow key={price.id} label={`From ${businessDate(price.effective_from)}`} value={format(price.selling_price)} />
          ))}
        </div>
      )}
    </Fields>
  );
}
