Make the home page (`/`) a text file analyzer.

- The user picks a `.txt` or `.csv` file. It is uploaded to the server as soon as it is picked (no separate upload button).
- After the upload, show the file's name, its size in bytes, and its number of lines (a trailing newline does not count as an extra line, so `a\nb\nc\n` has 3 lines). The server does the counting.
- While a file uploads, show the upload progress as a percentage that goes up as the file is sent.
- Files over 1 MB (1,048,576 bytes) and files that aren't `.txt` or `.csv` are rejected: show an error message on the page. A later successful upload clears the error and shows the new file.

Our QA tests find elements by `data-testid`:

| data-testid | element |
|---|---|
| `file-input` | the `<input type="file">` |
| `file-name` | element whose text is just the uploaded file's name |
| `file-size` | element whose text is just the size in bytes |
| `line-count` | element whose text is just the number of lines |
| `upload-progress` | element whose text is the progress percentage (e.g. `42%`), or a `<progress>` element |
| `upload-error` | the error message (absent, hidden or empty when there is no error) |
