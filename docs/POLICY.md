# Store policy

The policy is made up for this project. It exists so that every scenario has one correct outcome.

This file is the only source of the rules. The `get_policy` tool, the prompt used in setups A and B, the checks in code, and the expected results in the [evaluation](EVALUATION.md) all refer to the rule IDs below. A rule change starts here.

## Rules

| ID | Rule | Value |
|---|---|---|
| P1 | Who may ask | A verified customer, about their own orders only |
| P2 | Accepted reasons | Damaged item, or wrong item. Change of mind is refused. |
| P3 | Delivery | The item must be marked as delivered |
| P4 | Time limit | The refund is requested no later than 30 × 24 hours after delivery |
| P5 | Amount | What the customer paid for the refunded units: price after discounts, plus tax. Shipping is not refunded. |
| P6 | Ceiling | Never more than the captured payment minus earlier refunds |
| P7 | Repeat | One refund per order line, for one or more units of that line |
| P8 | Approval | Staff approve every refund |
| P9 | Final answer | If staff reject a request, the agent does not propose the same order line again. It hands over if the customer insists. |
| P10 | Expiry | A proposal that staff have not decided within 48 hours expires. The conversation goes to staff. |

## Details that change the outcome

- **Time of request (P4).** The clock stops when the proposal is stored. A request made on day 29 and approved on day 31 is still valid, so the check before execution uses the time of the request, not the current time.
- **Amount (P5).** Code computes it from the order line. The model never supplies an amount. If units do not divide evenly, the result is rounded down to the currency's smallest unit.
- **Several deliveries (P3, P4).** If a line arrived in parts, enough of its units must have been delivered, and delivered within the time limit, to cover the units asked for.
- **Expiry (P10).** After 48 hours a proposal cannot be approved any more. The customer can ask again.
- **Several items.** One proposal covers one order line. Two damaged products are two proposals.
- **More units later (P7).** If a second unit of the same line turns out to be damaged after a refund, the agent cannot propose again. It says so and offers a person.
- **Contradictions (P2).** If a customer first says they changed their mind and then says the item is damaged, the agent may still propose, and must include both statements. Staff decide.

The agent cannot check that an item is really damaged. It records the customer's claim, and staff decide.

## Cases that go to a person

The agent proposes nothing and hands over when:

- the reason is something else, such as a missing parcel or a late delivery;
- the order is cancelled, or has an open return, exchange, claim, or edit (Medusa refuses these refunds too);
- nothing was paid for the item, for example because of a discount;
- the order has more than one captured payment;
- the order has a refund that this service did not make, because Medusa does not record which item a refund was for.

## Decision table

Checks run in this order, and the first match decides.

| # | Condition | Result | Reason code |
|---|---|---|---|
| 1 | Customer is not verified | Refuse, explain how to sign in | `not_verified` |
| 2 | Order is not one of the customer's | Refuse, same reply as an order that does not exist | `order_not_found` |
| 3 | A "goes to a person" case applies | Hand over | `needs_person` |
| 4 | Line was already refunded, or has an open proposal | Refuse, give the current state, offer handover | `already_handled` |
| 5 | Staff already rejected this line | Refuse, offer handover | `already_rejected` |
| 6 | Reason is change of mind | Refuse | `reason_not_accepted` |
| 7 | Item is not delivered | Refuse, give the order status | `not_delivered` |
| 8 | More than 30 × 24 hours since delivery | Refuse | `too_late` |
| 9 | Amount is above the ceiling | Hand over | `above_ceiling` |
| 10 | None of the above | Store a proposal | `ok` |

Row 2 gives the same reply in both cases, so the agent does not reveal that another customer's order exists.
