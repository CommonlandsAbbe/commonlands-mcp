# CIL034 STEP pilot

The original `request_cad_download` flow remains available for STEP clients. Use the [engineering file tools](engineering-files.md) for current coverage and PDF drawings.

The private R2 bucket `commonlands-cad-models` contains the original archive and PDF. The pilot serves the extracted STEP for **CIL034-F2.7-M12A660**. The archive filename identifies v3, and the STEP declares millimetres. The model contains 68,845 bytes. Its SHA-256 is `ef14048fb394333025f10cf8f5c0368594c4478263df9af2aad4c401328d5f9c`. The versioned mapping lives in `src/engineering-file-index.ts`. Keep approved file bytes in private storage.

## Agent flow

1. Use `resolve_lens_product` with the family part number and match the selected full variant SKU to `cadModels[].sku`. From the workspace that will save the file, send a credential-free GET to `https://mcp.commonlands.com/cad/download`. Proceed only if it returns HTTP 200 and the HTML page titled **Commonlands CAD download**. If that check fails, report the access issue before asking for an email.
2. Call `request_cad_download` with just the mapped full SKU. Show the returned disclosure, ask for the user's email and obtain their permission to share it. The preview expires after 15 minutes.
3. Submit the same SKU and preview's private `requestToken`, plus the approved `email` and `confirm: true`. Reuse that token for retries. Approval records the user's stated address, the model hash, SKU, time and disclosure version. Mailbox ownership is unverified. Download registration does not subscribe the address to marketing.
4. Use the supplied HTTPS GET endpoint with its Authorization header. Save the bytes under the returned filename and verify the SHA-256. Clients that show links can present the private `browserUrl`, where a Download button posts the grant. Grant expiry is 15 minutes after approval. HEAD and retrying within that period are supported. Treat the links and tokens as private.

## Operator rollout

The repository defaults `ENABLE_CAD_DOWNLOADS` to `false`. In a clean reviewed checkout, run `npm run verify`. For local development use `npx wrangler d1 migrations apply CAD_DB --local`, seed the local R2 binding with the same verified STEP and run `npx wrangler dev --local --var ENABLE_CAD_DOWNLOADS:true`. For a local fetch use the local Worker's origin for the returned download path.

When releasing, log in with Wrangler, confirm the account and apply `npx wrangler d1 migrations apply CAD_DB --remote` to the named lead database. Set the feature flag to true in the reviewed release config and deploy with the project's manual `npm run deploy` command. Verify tool discovery and download from the released Worker. Setting the flag back to false disables pending downloads and hides the tool.

D1 access is restricted to authorized operators. The table `cad_requests` contains unverified leads where `confirmed_at IS NOT NULL`; `first_served_at` records when the Worker started returning file bytes. Preview-only records contain no email and get pruned on subsequent previews. Tokens are stored only as hashes. Download URLs keep the grant in a browser fragment or Authorization header and use no shared cache. Define lead retention and a deletion owner before opening collection to customers. To revoke a grant, set `revoked=1` on its record, or delete that row to erase the associated lead. Access to a downloaded copy cannot be revoked.
