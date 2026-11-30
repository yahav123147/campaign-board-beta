Synthetic public certificates in PEM format for Windows network observation fixtures. No private keys are retained.

mozilla-root and mozilla-cross use the same key; mozilla-cross is signed by windows-root. copied-ski-root has a different key but copies the Mozilla fixture SKI (20 bytes of 0x11). non-ca-root is self-signed with CA:FALSE. no-constraints-root is self-signed without basicConstraints. The fixture supplies Windows trust and TLS validation results without modifying any certificate store.

The issuer-* fixtures were generated locally with OpenSSL, using EC prime256v1 keys and `openssl x509 -req` with `basicConstraints=critical,CA:TRUE`:

- issuer-mozilla-root is a fake Mozilla root with SKI 20 bytes of 0x33. Only a test copy of the Mozilla list includes its fingerprint and key id.
- issuer-windows-root is the self-signed Windows-only R2 with SKI 20 bytes of 0x44.
- issuer-cross has R2's subject and public key, signed by issuer-mozilla-root. Its `authorityKeyIdentifier=keyid:always` extension contains 20 bytes of 0x33. Neither its fingerprint nor its own SKI is in the test Mozilla list. The observation can end its built chain at R2 while sending this cross certificate separately.
- issuer-cross-no-key uses the same cross-sign structure with `authorityKeyIdentifier=issuer:always`. Its AKI contains issuer and serial number without keyIdentifier and must not match the Mozilla list.

The self-signed fixtures also contain `authorityKeyIdentifier=keyid:always`. The R2 filter case therefore has a real AKI that does not match Mozilla. Fixture validity is 100 years; TLS validity and Windows trust remain supplied by the test observation, with no network or certificate-store changes.
