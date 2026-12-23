# Code signing policy

Free code signing provided by [SignPath.io](https://about.signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

## What is signed

Only the Windows programs that this repository builds are signed: the UstaPDF desktop application (`UstaPDF.exe` and the files inside it) and its installers (`UstaPDF Setup <version>.exe`, `UstaPDF <version>.exe`). They are built by the [Release workflow](.github/workflows/release.yml) on GitHub-hosted runners, from a tagged commit of this repository, and submitted to SignPath from that workflow. Nothing built on a personal computer is signed.

Third-party programs bundled with UstaPDF (the Eclipse Temurin Java runtime and veraPDF) keep their own signatures, or none; UstaPDF does not sign them as its own work.

The Microsoft Store package is signed by Microsoft after Store certification. The npm packages carry npm provenance attestations from the same workflow.

## Team roles

| Role | Members |
|---|---|
| Committers and reviewers | [ustapdf](https://github.com/ustapdf) |
| Approvers | [ustapdf](https://github.com/ustapdf) |

Every signing request is approved manually by an approver. All team members use multi-factor authentication for GitHub and SignPath.

## Privacy

UstaPDF processes documents on your computer. It does not send your files anywhere unless you use a feature that needs the network:

- **AI assistant** in the editor: the request and the document content you include are sent, with your own API key, to the provider you chose (Anthropic, OpenAI, Google Gemini or OpenRouter). Nothing is sent if you choose a model running on your own computer.
- **Update check**: if you agreed to it, the public list of releases is requested from GitHub at most once a day; nothing about you is sent.
- **Time-stamps** (RFC 3161): only a hash of the document is sent to the time-stamp server you choose (DigiCert by default).
- **Long-term validation**: certificate revocation data (OCSP/CRL) is downloaded from the addresses written in the certificates.
- **veraPDF / Java**: downloaded once on first PDF/A or PDF/UA validation unless they are bundled or offline mode is on.
- **OCR in the editor**: the OCR engine and language data are downloaded from a public CDN on first use.

The full statement is in [PRIVACY.md](PRIVACY.md).

This program will not transfer any other information to other networked systems unless specifically requested by the user or the person installing or operating it.
