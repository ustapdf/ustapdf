# UstaPDF for Claude Desktop

A local PDF editor for Claude: edit, redact, OCR, fill forms, sign, convert, validate PDF/A and PDF/UA, and embed 3D models. Files stay on your computer.

While the extension runs, the live editor is at http://127.0.0.1:7801/ (port configurable).

Network use: veraPDF (and Java, if missing) is downloaded once on the first PDF/A or PDF/UA validation unless "Never download anything" is on. Time-stamping sends only a document hash to the time-stamp server you choose (DigiCert by default). Long-term validation fetches certificate revocation data from the addresses in the certificates.

Source and documentation: https://github.com/ustapdf/ustapdf
License: MIT
