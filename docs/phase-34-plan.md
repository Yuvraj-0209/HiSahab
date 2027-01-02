# Phase 34 — Attendance and salesman pay

**Status: approved by the owner on 1 January 2027, with managers also seeing pay and khatas. Built and
tested on `feat/attendance-pay`, on top of Phase 33 (this phase's migration is `0018`). Going live with Phase 33.**

One change while building: each man's duties are shown under his name rather than in a last column, which
would be off-screen on a phone.

## Why

Salesmen are paid by the duty: ₹14,000 for 15 full-day duties. They work in twos and threes and alternate
days. Attendance is on paper, and a salary is an ordinary expense with an optional "Paid to" box, so the
app cannot say how many duties a man did, what he earned, or what he is still owed.

The owner's test for this phase: *when they ask me for salary, I look at the khata and pay what I owe.*

## Goals

1. Mark who was on duty while opening the day, in a few taps.
2. Open one tab at any time and see a date × salesman grid with each man's duty count.
3. See what each man is owed right now.
4. Type each salary payment once. It reaches the locker and the man's khata together.

## Not in this phase

Payslips, PF, ESI, tax, leave balances, overtime, half duties, clock-in times, salaries worked out for
managers or office staff, and deducting a cash shortage from pay.

It would be a failure, even if it worked, if:

- a day nobody marked looked the same as a day a man was absent;
- the khata gave a payday figure without saying which days it covers;
- a cash shortage reduced anybody's pay without a person deciding it.

## Approaches

**What a man is owed**

| | How it works | Trade-off |
|---|---|---|
| **Running khata (chosen by the owner)** | Owed before + earned − paid, carried forward | Nothing extra to enter; advances and late payments settle themselves. "Paid in December" can include November's work |
| Month by month | Each payment names its month | Each month closes alone, but a wrong month makes two months wrong, and one payment for two months is two entries |

**Pay rule.** Per duty, chosen by the owner over a fixed monthly salary.

**Where a duty is stored.** By salesman and date, not attached to the shift. Attaching it to the shift
would make every shift opened with ticks "not empty", so a shift opened on the wrong date could never be
voided (§6.8). That is the 5 October problem again.

## How it works

### Salesmen

Admin → **Salesmen**: name, optional phone, pay, and the starting point of his khata. No login, email or
password. This is a separate list from Users. A man who leaves is switched off, never deleted; his
history and anything owed to him stay.

### Opening a day

The open-shift sheet gains one section, for managers and admins:

```
Who was on duty?                 [ Same as 22 Dec ]
[✓] Ramesh   [✓] Suresh   [ ] Vikram   [ ] Mohan
                                       Mark later
```

- Nothing is ticked in advance. A pre-ticked name would record a duty nobody checked (§4.7).
- "Same as 22 Dec" copies the crew from two days earlier, because crews alternate. It is a tap, so it is
  still somebody's answer.
- "Mark later" opens the shift and leaves the day unmarked. An attendant opening a shift does not see
  this section, and the day is left unmarked too.
- The name that answers for the day's cash is a separate field and does not change.

### The Status tab

A new bottom tab for managers and admins, holding **Attendance** and **Lube stock** (moved from Cash).

```
‹ December 2026 ›             Entered up to 24 Dec · 1 day not marked
            1  2  3  4  5  6  7 …    Duties
Ramesh      ●  ·  ●  ·  ●  ?  ●        12
Suresh      ●  ·  ●  ·  ●  ?  ●        12
Vikram      ·  ●  ·  ●  ·  ?  ·        11
```

| Mark | Meaning |
|---|---|
| ● | On duty |
| · | Off |
| ? | The day was entered but nobody marked attendance |
| blank | The day has not been entered |

- The names stay in place while the dates scroll sideways on a phone.
- Tap a date to mark or correct it. Changing a day already marked needs a reason. Any entered day can be
  corrected, locked ones included: attendance moves no cash figure. Every change is audited.
- Tap a name for his own page: a month calendar and his khata.

### The khata

```
Salaries                     Counted up to 24 Dec. 7 days not entered, 1 not marked.
            Owed before   Duties   Earned      Paid    Owed now
Ramesh        ₹10,000       12    ₹11,200   ₹10,000    ₹11,200
Suresh             ₹0       12    ₹11,200    ₹4,000     ₹7,200
```

- `owed now = starting figure + earned − paid`, over everything since his starting date. It is worked
  out each time and never stored (§6.6). A minus figure means he has taken more than he has earned.
- **Earned is per calendar month, rounded to the whole rupee:** `duties × 14,000 ÷ 15`. So 15 is ₹14,000,
  16 is ₹14,933 and 13 is ₹12,133. Rounding each duty to ₹933.33 first would make 15 duties ₹13,999.95.
- **The line above the table matters most on payday.** Days are typed up late, so on 31 December the
  khata may only know about duties, *and payments*, up to the 24th. It always says so, and says how many
  days are unmarked. It never guesses the missing days.
- Until a starting point is entered the khata says "Set his starting point", never ₹0 (§6.8).

### Paying

Expenses → Salary → **pick the salesman**. One entry; the locker falls as it does now, and his khata falls
by the same amount. His page has a "Record salary" button that opens the same form when a shift is open.

- "Someone else" stays available for a manager's or cleaner's salary, and then needs a name in "Paid to".
- Salary paid by bank or UPI counts in the khata and leaves the locker alone, like any other expense.
- The existing rules stay: over ₹5,000 needs a photo (the signed register page or voucher), and over
  ₹1,000 is flagged for review before the day locks.
- Cancelling a salary expense cancels it in the khata. A correction carries the same man forward unless
  another is chosen.

### Past days

- Attendance can be filled in for any day already entered, from the paper register.
- A salary expense already recorded without a salesman or after "Someone else" appears under the khata as "Salary paid, no
  salesman chosen". An admin can name the man. The amount and the day do not change, and it is audited.
- The khata counts from the starting date itself. Duties and payments dated before it still show in the
  grid and the expenses, but are not counted: his starting figure already contains them.

## Data

One migration, `0018`.

**`salesmen`** — `outlet_id` (not derivable), `full_name`, `phone` (nullable), `is_active`. Unique on
`(outlet_id, lower(full_name))`.

**`salesman_pay_rates`** — append-only. `salesman_id`, `pay_amount` NUMERIC(12,2), `per_duties` SMALLINT
(14,000 and 15), `effective_from` DATE, `entered_by`. Two columns, because 933.33 would lose the exact
figure. The rate for a date is the greatest `effective_from <= date`, and the last entered among equals,
as `product_prices` does. A duty with no rate makes the earned figure `null`, never 0.

**`salesman_duties`** — `salesman_id`, `business_date`, `is_present`. Unique on
`(salesman_id, business_date)`. Corrected in place and audited, like `product_counts`: it is an
observation, not a money row. **No foreign key to `shifts`.**

**`salesman_opening_balances`** — `salesman_id`, `as_of_date`, `amount` (any sign), and §6.9's reversal
pair. One live row per man. The shape and the reasons are `credit_opening_balances`' (§5.2).

**`expenses.salesman_id`** — nullable FK. **`expense_categories.is_salary`** — boolean, default false; the
migration sets it on `SALARY`. An admin can set it on another category. It only decides whether the form
asks for a man; the row's own `salesman_id` decides the khata.

A day is *marked* when it has at least one duty row. Marking writes a row for every active man, present or
not, so "off" is an answer and an unmarked day is an absence of answers.

## Rules

- A duty needs a business date that has a shift (409 `DAY_NOT_ENTERED`) and at least one man present
  (422). Opening a shift offers active men only. Correcting a past day also offers men since switched
  off, because the register may name one. A man added later reads as off on days marked before he joined
  until somebody corrects them.
- Opening a second shift on one date adds to that day's men; it never counts a man twice.
- **Voiding a date's only shift removes that day's duties in the same transaction**, and the audit row
  lists them. Otherwise a day that never traded would earn three men a duty.
- A salary category needs a salesman or a "Paid to" name (422 `SALARY_NEEDS_A_NAME`).
- **§6.4 is unchanged.** No new cash term, and no reconciled day moves.

## API

| Route | Floor |
|---|---|
| `GET /salesmen` (name, pay, starting point), `GET /salesmen/{id}/pay-rates` | manager |
| `POST /salesmen`, `PATCH /salesmen/{id}`, `POST /salesmen/{id}/pay-rates` | admin |
| `POST /salesmen/{id}/opening-balance`, `POST …/reversals` | admin |
| `GET /attendance?month=2026-12` — grid, counts, entered-up-to, unmarked days | manager |
| `PATCH /attendance/{business_date}` — who was present, with a reason if already marked | manager |
| `GET /salesmen/khata?month=`, `GET /salesmen/{id}/khata` | manager |
| `PATCH /expenses/{id}/salesman` — name the man on an unnamed salary payment | admin |
| `POST /shifts` gains optional `on_duty` (manager floor for that field) | as now |
| `POST` / `PATCH` expenses and the expense reversal gain `salesman_id` | as now |

Money POSTs take an `Idempotency-Key`. Every write is audited. Money travels as strings and every total is
computed on the server (§14).

An attendant recording a salary expense cannot list salesmen, so he sees "Paid to" only, and the payment
lands in "no salesman chosen" for an admin to name.

## Screens

- `today.tsx`: the duty section in the open-shift sheet.
- `status.tsx` (new): the hub, the grid, one man's page, the khata.
- `admin_salesmen.tsx` (new): the list, pay and starting point.
- `expenses.tsx`: the salesman picker on a salary category.
- `tabs.ts`: **Status**, between Summary and Admin. An admin then has seven tabs and a manager six. Seven
  at 375 px is about 51 px each; the smoke suite checks that no label clips and every target is at least
  44 px. `/stock` routes keep their addresses and light up Status.

## Changes to CLAUDE.md, made first

§5.0 (new tables), §5.1 (`is_salary`), a new §5.2b, a new §6.13, §6.8 (void removes duties), §8, §10, §11
Phase 34, §12 ("Payroll, attendance" narrows to statutory payroll), §13 (the khata knows only entered
days; whole duties only), §14.

## Tests that must exist

- 15 duties is ₹14,000, 16 is ₹14,933, 13 is ₹12,133; a rate change mid-month uses each duty's own rate.
- November and December from the owner's example: ₹4,000 advance, ₹10,000 on 3 December, ₹14,933 owed.
- An unmarked day is not an absence, and is counted in the "not marked" figure.
- A salary expense lowers `expected_closing` and the khata by the same amount, once; by bank, only the
  khata.
- Cancelling or correcting a salary puts the khata right, including moving it to another man.
- Duties and payments before the starting date are not counted; no starting point gives `null`, not 0.
- A shift opened with duties ticked can still be voided, and its duties go with it.
- The same man cannot be counted twice on one date; a switched-off man keeps his history and khata.
- A manager reads pay and khatas but is refused changing them (403). An attendant is refused all of it,
  and `on_duty`.
- Naming a past salary payment leaves every cash figure byte-identical.

## Build order

1. Salesmen, pay and starting points
2. Attendance: the open-shift ticks, the grid and the Status tab
3. Salary expenses tied to a man, and the khata

Steps 1 and 2 are useful without step 3.

## Confirmed

Managers see what each man earns and is owed. Only an admin changes it. The starting date and anything
already owed are entered in the app, per man.

## Calls made here, open to correction

- Whole duties only.
- Each man can have his own rate; all of them can be given ₹14,000 for 15.
- A salary over ₹5,000 keeps needing a photo.
- A cash shortage stays separate from pay.
- Managers mark and correct attendance; only admins change the list, pay and starting points.
- A salary paid to a salesman stores his name in "Paid to" as well, so every expense list reads the same.
- A salesman can only be chosen on a salary category. A switched-off man can still be paid what he is owed.
- Salary with no salesman chosen is listed for the month being looked at, because a cleaner's or a
  manager's salary belongs there for good and is not a mistake.
