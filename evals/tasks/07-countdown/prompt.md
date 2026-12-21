Make the home page (`/`) a countdown timer.

- A number input chooses how many seconds to count down from (default 10).
- "Start" starts the countdown: the remaining seconds go down by one every second, updated live, until 0. Then the status reads "Done".
- "Cancel" stops a running countdown. The status goes back to "Idle".
- While idle (before starting, after cancelling, and when the number is changed), the remaining time shows the chosen number of seconds.
- Status is one of "Idle", "Running", "Done".
- Every visitor has their own timer.

Our QA tests find elements by `data-testid`:

| data-testid | element |
|---|---|
| `seconds` | the number input |
| `start` | the "Start" button |
| `cancel` | the "Cancel" button |
| `remaining` | element whose text is just the remaining seconds |
| `status` | element whose text is just the status |
