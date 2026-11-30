Synthetic public certificates in PEM format for Windows network observation fixtures. Names below omit `.crt.txt`. No private keys are retained. Tests supply Windows trust and TLS validation results without changing certificate stores or contacting a network.

Every fixture:

- `windows-root`: self-signed CA used as a Windows-only inspection root and as the signer of `mozilla-cross`.
- `mozilla-root`: self-signed CA with SKI 20 bytes of 0x11. Its fingerprint and SKI appear only in the synthetic Mozilla list.
- `mozilla-cross`: the same subject and public key as `mozilla-root`, signed by `windows-root`, with the same 0x11 SKI. The fixture chain [mozilla-cross, windows-root] exercises a non-root Mozilla SKI match. As a single Windows anchor [mozilla-cross], its SKI alone must not make it clean.
- `copied-ski-root`: self-signed inspection CA with a different public key from `mozilla-root`, but SKI and AKI both 20 bytes of 0x11. Its subject and issuer have identical DER encodings. It was regenerated together with `copied-ski-leaf` so the negative built-chain case has a valid signature chain.
- `copied-ski-leaf`: CA:FALSE certificate signed by `copied-ski-root`. Its AKI is 20 bytes of 0x11, its SKI is derived from its own key, and its subject differs from the root's subject. The full chain [copied-ski-leaf, copied-ski-root] must remain inspected despite the leaf's Mozilla-matching AKI.
- `non-ca-root`: self-signed certificate with CA:FALSE. It must not be exported even when the observation reports Windows trust.
- `no-constraints-root`: self-signed certificate without basicConstraints. It must not be exported even when the observation reports Windows trust.
- `issuer-mozilla-root`: self-signed fake Mozilla CA with SKI and AKI 20 bytes of 0x33. Its fingerprint and key id appear only in the synthetic Mozilla list.
- `issuer-windows-root`: self-signed Windows-only CA (R2), with SKI and AKI 20 bytes of 0x44.
- `issuer-cross`: R2's encoded subject and public key, signed by `issuer-mozilla-root`. Its SKI is 20 bytes of 0x44 and its AKI keyIdentifier is 20 bytes of 0x33. Neither its fingerprint nor its own SKI appears in the synthetic Mozilla list.
- `issuer-cross-no-key`: the same cross-sign structure as `issuer-cross`, but with `authorityKeyIdentifier=issuer:always`. Its AKI contains issuer and serial number without keyIdentifier, which must not match the Mozilla list.
- `issuer-intermediate`: CA signed by R2, with a key-derived SKI and AKI 20 bytes of 0x44.
- `issuer-leaf`: CA:FALSE certificate signed by `issuer-intermediate`, with a key-derived SKI and its signer's SKI as AKI.
- `issuer-cross-wrong-key`: CA certificate copying R2's encoded subject but carrying a different public key and a key-derived SKI. A temporary synthetic issuer named `Board test forged issuer`, with SKI 20 bytes of 0x33, signed it, giving it a Mozilla-matching AKI. That issuer's key and certificate were discarded. This is an unrelated sent certificate, not a valid cross-sign of R2; it must not suppress export of `issuer-windows-root`.
- `encoded-self-signed-distinct-ski`: same construction as `encoded-self-signed-root` (PrintableString issuer CN, UTF8String subject CN, its own key and serial 2, temporary signing certificate with SKI 20 bytes of 0x33 discarded), but its own SKI is 20 bytes of 0x22, so AKI (0x33) differs from SKI. Only the decoded-name self-issued rule rejects it: inspected, exported. Generated locally with /usr/bin/openssl (LibreSSL 3.3.6) on 30.11.2026.
- `encoded-self-signed-root`: self-signed CA whose signature verifies with its own public key, with SKI and AKI both 20 bytes of 0x33. The issuer CN is encoded as PrintableString and the otherwise equal subject CN as UTF8String. Raw name inequality must not let this self-signed inspection anchor match Mozilla by AKI.

Full issuer-chain scenarios:

- Sent [issuer-leaf, issuer-intermediate, issuer-cross], built [issuer-leaf, issuer-intermediate, issuer-windows-root]: only the sent cross-sign's AKI makes the host clean. Removing the sent-certificate loop's `Test-NetworkMozillaIssuer` call breaks this case.
- Built [issuer-leaf, issuer-intermediate, issuer-cross, issuer-mozilla-root], sent []: the complete alternate chain matches the Mozilla root's fingerprint.
- Built [issuer-leaf, issuer-intermediate, issuer-cross], sent [], Windows trusted: the cross-sign itself is the Windows anchor. The Mozilla list contains the 0x33 key id and an all-zero placeholder fingerprint, excluding `issuer-mozilla-root`'s fingerprint. Only the built-chain loop's `Test-NetworkMozillaIssuer` call makes this case clean. Both this and the sent-cross-sign case require no `filter.pem` in the Windows persistence tests.
- Built [issuer-leaf, issuer-intermediate, issuer-windows-root], sent [issuer-cross-wrong-key]: inspected, exporting `issuer-windows-root`.
- Built [encoded-self-signed-root], sent [] or [encoded-self-signed-root]: inspected, exporting `encoded-self-signed-root`.

The issuer, copied-SKI and encoded-name fixtures were generated locally with `/usr/bin/openssl` (LibreSSL 3.3.6), temporary EC prime256v1 keys, `req -new`, and `x509 -req -sha256 -days 36500 -set_serial 1 -extfile`. CA extension files set `basicConstraints=critical,CA:TRUE`; leaf extension files set CA:FALSE. They also set the documented `subjectKeyIdentifier` (or `hash`) and `authorityKeyIdentifier=keyid:always`, except for the issuer/serial-only variant. Self-signed roots use `-signkey`; descendants use `-CA` and `-CAkey`.

For each encoded-name fixture, a temporary signing certificate was created with a request config containing `string_mask=nombstr` and CN `Board test encoded root`. A second request used the same private key and CN with `string_mask=utf8only`. Signing that second request with the temporary certificate and the same key preserved the PrintableString issuer and UTF8String subject. `openssl asn1parse` confirms the two tags, and the Node fixture test verifies the signature with the certificate's own public key, both name encodings, and AKI = SKI, except for `encoded-self-signed-distinct-ski` (serial 2), whose SKI is 20 bytes of 0x22 and AKI is 20 bytes of 0x33. No non-self-issued substitute was needed.

Temporary private keys and signing files were deleted; only public `.crt.txt` files are retained for privacy scanning. The regenerated certificates have 100-year validity. Runtime classification tests use the same cases on any available PowerShell; Windows persistence tests additionally check the record and exact exported PEM.
