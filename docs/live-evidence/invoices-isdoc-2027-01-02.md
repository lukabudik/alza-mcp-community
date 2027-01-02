# Invoice list, PDF and ISDOC download (OR13, OR14, OR15): web capture and live run (2027-01-02)

Alza announces ISDOC invoices for business customers at
`https://www.alza.cz/snadnejsi-import-faktur` and serves them from the "Doklady" page,
`https://www.alza.cz/my-account/documents.htm`. This record describes the requests that
page makes and a run of the two MCP tools built on them. User, order, invoice and document numbers, GUIDs, link hashes and amounts are
left out or replaced with placeholders.

**Web session**: the account owner's business account, signed in to www.alza.cz in Chrome. The
page's own requests were observed; they carry `Authorization` with the token the web page
gets from `www.alza.cz/api/identity/v1/accesstoken`.
**MCP session**: the same account, signed in with the mobile OAuth token this server uses,
requests sent through the `curl_cffi` sidecar.
**Result**: all four routes are `live-verified` with both tokens.

## Requests the web page sends

| Row | Request | Result |
|---|---|---|
| OR13 | `GET webapi.alza.cz/api/users/{userId}/v1/invoices/result?filterTypes=1&periods=0&country=cz&productFilterType=0&limit=10&offset=0` | 200 `{self, paging {limit, size, first, previous, next}, value[]}` |
| OR14 | `GET webapi.alza.cz/api/users/{userId}/v1/invoices/download/options?country=cz&documentIds={documentId}` | 200 `{self, title, downloadOptions[]}` with `PDF` and `ISDOC` |
| OR15 | `POST webapi.alza.cz/api/users/{userId}/v1/invoices/download/requests?country=cz`, JSON `{"documentIds":["{documentId}"]}` | 202 `{self, requestId}` (GUID) |
| OR15 | `GET webapi.alza.cz/api/invoices/v1/attachment/{requestId}` | 200 `application/octet-stream`, `content-disposition: attachment; filename={invoiceNumber}.isdoc; filename*=UTF-8''{invoiceNumber}.isdoc` |

## List entry (OR13)

```json
{
  "onDetailClick": { "webLink": "…", "href": "…", "appLink": "orderDetail", "name": "<order number>", "enabled": true },
  "downloadAction": { "href": "…/v1/invoices/download/options?country=cz&documentIds=<documentId>", "appLink": "userInvoiceDownloadOptions", "name": "Faktura <invoice number>", "enabled": true },
  "icon": null,
  "invoicePhase": 3,
  "createdDate": "<UTC timestamp>",
  "dueDate": "<UTC timestamp>",
  "variableSymbol": "<digits>",
  "price": "<amount> Kč",
  "priceWithVat": "<amount> Kč",
  "priceToPay": "<amount> Kč"
}
```

The entry has no id field. The document id appears only in `downloadAction.href`, and it
is not the invoice number.

Filter codes, each read from the request the page sent after the filter was clicked:

| `filterTypes` | Page label | `periods` | Page label |
|---|---|---|---|
| 0 | Vše | 0 | Vše |
| 1 | Faktury | 1 | Aktuální kvartál |
| 2 | Dobropisy | 2 | Minulý kvartál |
| 3 | Neuhrazené faktury | 3 | Aktuální rok |
| 4 | Neuhrazené faktury po splatnosti | 4 | Minulý rok |

## Download options (OR14)

- `PDF`: `onActionClick.href` is a direct `https://pdf.alza.cz:443/…` link
  (`documentAttachment`).
- `ISDOC`: `onActionClick.form` is a `POST` to `…/download/requests` with one hidden field,
  `documentIds` (`itemType: "set"`).

## ISDOC file (OR15)

One file was downloaded: about 7 kB, UTF-8 XML, root `Invoice` in
`http://isdoc.cz/namespace/2013`, version `6.0.2`. The first eight characters of the
`requestId` matched the attachment GUID in the file's download URL.

## Run through the MCP tools

| Call | Result |
|---|---|
| `invoice_list` with each of the five `type` values and each `period` | 200; every entry returned a `document_id` and `document_name` |
| `invoice_list` `limit: 50`, `limit: 100` | 50 and 100 entries, `paging.limit` echoes the value |
| `invoice_list` `offset: 10` | next page, no overlap with the first |
| `invoice_download` `isdoc`, invoice | attachment 404 (`application/problem+json`), then 200 on the next poll; 1.2 s in total; byte-identical to the file downloaded from the web page |
| `invoice_download` `isdoc`, credit note | same: one 404, then 200 |
| `invoice_download` `pdf`, invoice | 200 `application/pdf`, `%PDF-1.7`, file name `{invoiceNumber}.pdf` |

So the attachment route answers 404 until the file is generated, and `invoice_download`
polls it once a second for up to 30 s. Any other status fails at once.

## Open points

- The page sends no status request between the 202 and the download. It probably learns
  that the file is ready over its SignalR connection (not inspected).
- Only a business account was tested. Whether Alza offers ISDOC to private customers is not
  known; if it does not, the tool reports the formats that are available.
- `documentIds` is a set, so one request may accept several documents. Not tried.
- Plain HTTP without a browser fingerprint gets a Cloudflare 403 on `webapi.alza.cz`.
