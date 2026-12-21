Make the home page (`/`) a sign-up form for a mailing list.

- Fields: name and email, and a "Create account" submit button.
- Validate on the server when the form is submitted: the name is required, and the email must look like an email address (something@something.something). Show an error message next to each invalid field; fields that are valid show no error.
- Creating an account is slow: simulate it with a 1-second delay on the server.
- While an account is being created, the submit button must be disabled and read "Saving…", so a double click or a second click can never create the account twice. Afterwards it reads "Create account" again.
- After a successful sign-up, clear both fields and add the person to a list of sign-ups below the form, showing their name and email.
- Every visitor sees their own list.

Our QA tests find elements by `data-testid`:

| data-testid | element |
|---|---|
| `name` | the name input |
| `email` | the email input |
| `submit` | the submit button |
| `name-error` | the name error message (absent or empty when there is no error) |
| `email-error` | the email error message (absent or empty when there is no error) |
| `signup` | each entry in the list of sign-ups |
