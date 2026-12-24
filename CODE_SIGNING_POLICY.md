# Code signing policy

## Current state

The Windows installers and the portable program published on GitHub are **not signed** at present. Windows may show a SmartScreen warning the first time they are run.

- Every release publishes `SHA256SUMS.txt`; compare a downloaded file with it before running it. The in-app updater does this itself before it installs anything.
- The Microsoft Store package is signed by Microsoft after Store certification.
- The npm packages carry npm provenance attestations from the release workflow.

An application to the [SignPath Foundation](https://signpath.org/) free code signing program for open-source projects was made in December 2026 and was not approved: the program asks for more public adoption than a new project has. The project will apply again when it has grown. The rest of this page describes how signing will work once a certificate is available; the release workflow already contains the steps and skips them while no signing account is configured.

## What will be signed

Only the Windows programs that this repository builds: the UstaPDF desktop application (`UstaPDF.exe` and the files inside it) and its installers (`UstaPDF Setup <version>.exe`, `UstaPDF <version>.exe`). They are built by the [Release workflow](.github/workflows/release.yml) on GitHub-hosted runners, from a tagged commit of this repository, and submitted for signing from that workflow. Nothing built on a personal computer is signed.

Third-party programs bundled with UstaPDF (the Eclipse Temurin Java runtime and veraPDF) keep their own signatures, or none; UstaPDF does not sign them as its own work.

## Team roles

| Role | Members |
|---|---|
| Committers and reviewers | [ustapdf](https://github.com/ustapdf) |
| Approvers | [ustapdf](https://github.com/ustapdf) |

Every signing request is approved manually by an approver. All team members use multi-factor authentication for GitHub and for the signing service.

## Privacy

UstaPDF processes documents on your computer and sends nothing anywhere unless you use a feature that needs the network. What those features are, and what each one sends, is in [PRIVACY.md](PRIVACY.md).

This program will not transfer any other information to other networked systems unless specifically requested by the user or the person installing or operating it.
