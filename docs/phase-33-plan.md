# Phase 33 — Lube stock

**Status: approved by the owner on 31 December 2026 (sealed packs only; oil money goes into the same
locker as fuel cash). Built on
`feat/lube-stock`; not deployed.**

## Why

The owner wants every rupee and every item sold to be accounted for. Today oil is an amount and an
optional note (`non_fuel_sales`). Nobody can say how many bottles should be on the shelf, whether one
is missing, or what the oil earned.

There is also a live arithmetic trap. `accountable_cash` subtracts every `credit_sales` row, so oil
given on udhaar needs a matching `non_fuel_sales` row. If only the udhaar is typed, ₹500 of oil makes
the salesman look ₹500 over, or hides a real ₹500 shortage. Nothing on screen says so.

## Goals

1. Know how many of each product should be on the shelf, and see what is missing.
2. Record a day's oil in under a minute: product, number sold, done.
3. One udhaar slip is one entry, even with fuel and oil on it, and expected cash comes out right.
4. Know what was paid for stock and what it earned.

## Not in this phase

Fuel tanks and tanker deliveries, GST, barcodes, batch or expiry numbers, supplier credit balances,
purchase orders, and loose oil sold from a drum (see "To confirm").

It would be a failure, even if it worked, if:

- a missing bottle became anybody's debt automatically;
- staff had to type false quantities to make a figure balance;
- expected cash changed for a day already reconciled.

## Approaches

| | How sales are known | Trade-off |
|---|---|---|
| **Type what sold (chosen by the owner)** | One line per product per day; shelf counts are separate | Two independent records, so a missing bottle shows as missing. Somebody must type each product |
| Count the shelf nightly | Sold = opening + bought − counted | No sale can be forgotten, but a stolen bottle reads as a sale and the salesman comes up short for it. §4.7's argument exactly |
| Keep today's total amount | Compare value only | Cannot say which product is missing. Dropped |

## How it works

### Selling

Entry → **Oil and other sales** (today's "Non-fuel sales"):

```
Oil and other sales · 30 Dec
Engine oil 1 L     [ − 4 + ]  × ₹400     ₹1,600
Coolant 1 L        [ − 1 + ]  × ₹250       ₹250
Gear oil 1 L       [ − 0 + ]  × ₹450          –
                          [ Save ₹1,850 ]
Something else (amount and note)   ·   On udhaar
```

- The amount is `quantity × price`, computed by the server. The client never sends it (§3 rule 7).
  The total on the Save button also comes from the server (a read-only preview route).
- The price is the one in effect on the shift's `business_date`.
- **Sold for less:** a line may carry a different price, with a mandatory reason. The normal price is
  stored beside it and the day review shows it. Without this, staff would type a wrong quantity to
  make the money match, which is §6.8's warning.
- **More than the shelf holds is accepted**, not refused. Days are typed after the fact, and the
  usual cause is a purchase nobody has entered yet. The stock screen shows the negative figure.
- "Something else" keeps today's amount and note for work with no stock, such as a puncture repair.

### Oil on udhaar

The udhaar form gains **Add oil**. "On udhaar" on the oil screen opens the same form.

```
Customer   Bhullar Transport
Fuel       ₹5,000
Oil        Engine oil 1 L × 1        ₹500
Slip total                         ₹5,500
Receipt    1 photo
```

One request, one transaction, writes one `credit_sales` row for the whole slip (₹5,500) and one
`non_fuel_sales` row per product (₹500), linked together. Expected cash then adds ₹500 and subtracts
₹5,500, which is right because the ₹5,000 is already in the meters.

- The credit limit is checked against the slip total. Receipt and override rules are unchanged.
- The amount × litres check compares the fuel part only.
- Cancelling the udhaar cancels its oil lines in the same transaction. An oil line on a slip cannot be
  cancelled alone (409 `LINKED_TO_CREDIT_SALE`).
- **Correcting a slip while the shift is open:** changing an oil line's quantity or price updates the
  slip total in the same transaction; editing the slip's `amount` edits its non-product part. The two
  rows can never disagree, because only the server writes the total.
- **Old rows are not touched.** A blank fuel type can mean oil, or fuel where nobody chose the type,
  so there is no honest automatic fix.

### Buying

Cash tab → **Lube stock** → Record a purchase: date, supplier, bill number, bill photo (required), one
line per product with quantity and **what the line cost in total, GST included**. The server adds the
lines and the screen shows the total to check against the bill.

**Paid from:**

- **The locker** — tied to the open shift, and its date is that shift's. Expected locker cash falls by
  the total.
- **The bank, or not paid yet** — a date and no shift. No effect on cash.

A shift means the money left the locker; a date alone means it did not. That is §5.2's repayment rule,
used again. **A purchase is never an expense**: the money became stock. Booking it as one would count
the cost twice, once when bought and again when sold.

If the salesman paid a supplier from his hand, his gap shows that amount, as it does for any bill
(§13.33). The day review lists the purchase beside the gap.

### Counting

Lube stock → Count the shelf. The date means **after that day's sales**, so a count taken before
opening on the 1st is dated the 31st.

- The expected number is **hidden until the count is saved**. A count typed with the answer on screen
  is not a second observation (§4.7).
- A product's first count is its starting stock. It also asks for the unit cost.
- `should be = last count + bought since − sold since`. `missing = should be − counted`.
- **Never booked against anyone.** The app shows the number and its cost. A note may explain it
  ("used in the generator"); a blank note reads "not explained".
- **A count waits for its days.** If entry has only reached 28 Dec, a 31 Dec count is saved and reads
  "compares once 31 Dec is entered". Comparing early would report every untyped sale as theft.
  Entered means: a closed or locked shift exists on that date or later, and no shift on or before it
  is still open.
- A count the shelf disagrees with re-starts the running figure from the counted number, as a locker
  count does (§6.5).

### What stock earned

Bottles are costed oldest first. Then this always holds exactly, and Phase 22's profit check needs it:

```
starting value + purchases = cost of what sold + cost of what is missing + value on the shelf
```

Shop margin = sales − cost of what sold. It sits beside gross fuel margin on the Summary tab and is
**unknown, never ₹0,** if any product sold has no cost (§13.21).

## Data

Migration `0017`. All amounts `NUMERIC(12,2)`; quantities are whole packs (`INTEGER`).

**`products`** — `outlet_id`, `name`, `pack_size` (text, "1 L"), `low_stock_level` (nullable),
`is_active`. Unique on `(outlet_id, lower(name), lower(pack_size))`. `pack_size` cannot change after
creation, because it says what one unit was; `name` can, audited. Retired, never deleted.

**`product_prices`** — `product_id`, `selling_price`, `effective_from` (**DATE**), `entered_by`. Append
only. A date, not an instant: no 06:00 revision applies here. Two rows may share a date and the last
entered wins; a unique key would have made a price mistyped today uncorrectable until tomorrow.

**`product_purchases`** — `outlet_id`, `business_date`, `shift_id` (nullable), `supplier`,
`bill_reference`, `total`, `attachment_id` NOT NULL, `reverses_id` + `reversal_reason` (§6.9). A shift
means paid from the locker. The design first had a `paid_from` column saying the same thing; it was
dropped while building, because two columns holding one fact can disagree.

**`product_purchase_lines`** — `purchase_id`, `product_id`, `quantity`, `line_cost`. A reversal carries
negated lines.

**`product_counts`** — `product_id`, `business_date`, `counted_quantity` (≥ 0, and 0 is an
answer), `starting_unit_cost` (first count only), `note`. Unique on `(product_id, business_date)`. A
typing mistake is corrected in place with a mandatory reason, audited: a count is an observation, not
a money row.

**`non_fuel_sales` gains** `product_id`, `quantity`, `list_price`, `unit_price`, `price_reason`,
`credit_sale_id`, all nullable. CHECKs: the product fields are all present or all absent;
`amount = quantity × unit_price`; a different price has a reason; a `credit_sale_id` needs a product.

**`daily_cash_summaries` gains** `cash_stock_purchases` NOT NULL DEFAULT 0. Zero is true for every
existing day, because no purchase could be recorded before this.

Nothing stores a stock level, a missing figure or a cost. All are worked out on read (§6.6).

## The cash equation

```
expected_closing = … − cash_expenses − cash_stock_purchases − bank_deposits − shortfalls_booked
```

It is not in `accountable_cash`, for §6.4's Phase 17 reason: the locker pays the bills, not the
salesman. No other term changes. Product sales stay inside `non_fuel_sales_total`.

## API

| Route | Who |
|---|---|
| `GET /products` (name, pack, price; cost and stock only for managers) | attendant |
| `POST` / `PATCH /products`, `POST /products/{id}/prices` | admin |
| `POST /shifts/{id}/product-sales/preview` (computes, writes nothing) | attendant, own shift |
| `POST /shifts/{id}/product-sales`, `PATCH …/{sale_id}` | attendant, own open shift |
| `POST /shifts/{id}/product-sales/{sale_id}/reversals` (may carry a corrected quantity) | manager |
| `POST /shifts/{id}/credit-sales` gains `product_lines`; `amount` is the part that is not products | attendant, own open shift |
| `GET` / `POST /product-purchases`, `POST …/preview` (the bill's total, writes nothing), `POST …/{id}/reversals` | manager |
| `GET` / `POST /product-counts`, `PATCH …/{id}` | manager |
| `GET /product-stock` | manager |

- Every money POST takes an `Idempotency-Key` and is added to the client's list. Every write is audited.
  The preview writes nothing, so it joins the audit test's exemption list with that reason.
- Reversals need a manager, and an admin once the shift is locked, like every other money row. A
  reversal keeps its original's date, so stock and cash both correct on the day they were wrong.
- `POST /uploads/receipt` accepts `business_date` instead of `shift_id`, manager floor, never in the
  future. A bank-paid purchase may have no open shift to upload against.
- `attachments.link` and `may_read` learn about `product_purchases`, so one photo still justifies one
  live row.
- `credit_sales` reversal: `replacement_amount` keeps its meaning for slips without oil. With oil, the
  replacement gives the new lines and the new non-product amount.

New refusals: `PRODUCT_INACTIVE`, `NO_PRODUCT_PRICE_FOR_DATE`, `LINKED_TO_CREDIT_SALE`,
`COUNT_ALREADY_EXISTS`, `FIRST_COUNT_NEEDS_COST`, `PRICE_REASON_REQUIRED`.

## Screens

- **Entry → Oil and other sales:** the stepper list above, products sold recently first.
- **Udhaar form:** "Add oil", collapsed until used, and it stays open through a run (Phase 31).
- **Cash → Lube stock (new):** each product's stock, value, "low" badge and last missing figure;
  Record a purchase; Count the shelf; history.
- **Admin → Products (new):** products and dated prices.
- **Day review (Phase 32):** oil sold by product, prices below normal, purchases paid from the locker.
- **Alerts:** a new kind, `stock_missing`, worked out on read like the other six.
- **Customer ledger and bill:** an oil line names the product.

## Changes to CLAUDE.md, made first

- §5.0 the new tables; §5.2 the tables above; §6.4 the new term; new §6.12 on stock.
- §8 permissions; §10 tests; §11 Phase 33.
- §12: lube stock moves into scope. Fuel tank stock and tanker intake stay out.
- §13: whole packs only; oldest-first costing; a late entry can change an old missing figure; §13.2
  narrows to "something else".
- §14 guardrails: a stock purchase is never an expense, and a bank debit for one is `is_expense = no`;
  never read a blank fuel type as oil; never show the expected number before a count is saved; never
  book a missing bottle to a person; never compare a count with days not yet entered.

## Tests that must exist

- Oil on udhaar leaves the salesman's gap unchanged; a mixed ₹5,500 slip works out exactly. Written
  first, with the wrong result today (udhaar only) recorded beside it.
- Cash and card oil sales both give the right expected cash (§6.4's worked example).
- A locker purchase lowers `expected_closing` by its total and leaves `accountable_cash` and total
  expenses alone; a bank purchase changes neither. Reversal nets both to zero.
- 10 counted + 12 bought − 4 sold = 18; counted 17 → 1 missing; the next figure starts from 17.
- A count ahead of entry reads as waiting, then compares once the day is closed.
- Oldest-first costing ties out exactly, including a line cost that does not divide evenly.
- A price change does not alter an earlier day's sale. A backdated price does not alter a stored row.
- Cancelling a slip cancels its oil lines and returns the stock; a retried POST writes once.
- An attendant sees no cost or stock, and cannot record a purchase or a count.
- A reconciled day's stored figures are byte-identical after the migration.
- A shift with a purchase on it cannot be voided (§6.8, through the catalogue check).
- Browser: a day's oil typed in both palettes; the expected number absent before a count is saved.

## Build order

Each step passes every test before the next begins.

1. CLAUDE.md, migration `0017`, products and prices, Admin screen.
2. Product sales and oil on udhaar, with day review. This step alone fixes the cash trap.
3. Purchases, the new cash term, uploads without a shift.
4. Counts, the stock screen, the alert, shop margin on the Summary.

Steps 1 and 2 can go live together before 3 and 4.

## To confirm

1. **Is anything sold loose from a drum or by the litre?** The design counts sealed packs only. Loose
   oil needs a fractional quantity and a unit, which changes the tables.
2. **Does the shift's salesman take the oil money, into the same locker?** Assumed yes. If not, product
   sales must stay out of his expected cash.

## Calls made here, open to correction

- An attendant may sell below the normal price, with a reason.
- The bill photo is mandatory on every purchase, whatever its size.
- Purchases and counts are for managers and admins; products and prices are for admins.
- Money owed to a supplier is not tracked.
