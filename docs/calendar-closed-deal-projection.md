# Closed Deal completion scenario

In **Calendar shading**, select **Projected net profit (all CD become DD)**. The selected-date panel compares actual net, projected net, and the change if unfinished Closed Deals are fully paid. It shows outstanding collection and an editable estimated total commission percentage (default 40%, including any expected daily overrides and incentives). Actual report values remain visible.

Each calendar box and its projected-net figure have an outline: green for projected profit, red for projected loss, gray for break-even or an incomplete estimate. The outer outline uses the selected currency. Projected figures and outlines stay visible with **Inquiry-date ad return** and other shading filters; background colors keep following the selected filter. Selected dates retain their selection ring.

For each currency:

`Projected net = actual net + full recorded value of unfinished CD − estimated commission on that value`

Completed orders retain their actual paid value, refunds and commission. Pending order prices are counted once, including deposits already received; deposits are not added again as completed revenue. Outstanding collection is shown separately. The commission assumption is calculated to cents with at most two decimal percentage places. It is an aggregate scenario, not a prediction of future payroll rounding or completion dates. Rates up to 160% allow the existing maximum base rate plus additional incentives.

Inquiry-date mode groups unfinished orders under the client's first inquiry date. Daily mode adds only unfinished CD closed on that date to its existing transaction-date result. Orders already completed on another date are not added again. Missing prices, incomplete costs or unknown actual commissions prevent a complete net estimate. Currencies stay separate, and verified zero-spend dates keep neutral advertising colors while retaining their numeric projected net.

The projection uses the existing authorized calendar inputs. Filter and commission changes run in the browser without additional database reads. Hourly refresh and manual refresh keep the existing behavior. No financial records, quota settings, salary adjustments or database schema are changed by the scenario.
