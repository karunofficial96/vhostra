# Vhostra 1.1.5 — Stability and Usability Update

This release focuses on improving application reliability, usability, security and the development experience.

## User Interface and Experience

- Added automatic scrolling to newly opened forms, panels and relevant messages throughout the application.
- Improved keyboard focus management and accessibility.
- Improved navigation when adding, editing, repairing and removing Sites.
- Improved automatic refresh of Site information and Dashboard statistics.
- Prevented duplicate Site submissions.
- Added support for reduced-motion preferences.

## Stability and Reliability

- Improved Docker file ownership and permission handling.
- Resolved permission-related issues during runtime replacement.
- Improved OpenLiteSpeed worker group configuration.
- Improved phpMyAdmin file ownership and database privilege handling.
- Improved MariaDB recovery and migration backup protection.
- Improved SSL certificate directory management.

## Security and Privacy

- Improved website log file permissions.
- Updated dependencies to address identified vulnerabilities; the production dependency audit reported no advisories.
- Preserved existing certificate and private-key protections.
- No telemetry, analytics, tracking or additional privacy-related data collection was introduced.

## Testing and Compatibility

- All 205 automated tests passed.
- Native Linux Electron GUI acceptance tests passed.
- Packaging verification passed across Windows, macOS and Linux for x64 and ARM64 architectures.
- Release assets and SHA-256 checksums were verified.

## Upgrade Information

Existing Vhostra users can download and install this update using the normal update process.

Users upgrading from older runtime environments should retain their migration backups until their websites and databases have been verified.

## Known Limitations

- macOS packages remain ad hoc signed and are not notarized.
- Windows packages remain unsigned.
- Windows interactive certificate trust verification remains outstanding.
- Eleven moderate advisories remain in development and packaging tooling.
- Exhaustive testing of every runtime combination and application workflow remains ongoing.

## Downloads

Choose the appropriate installer for your operating system and processor architecture from the Assets section below.

Vhostra remains focused on providing a lightweight, secure, privacy-friendly and reliable local website development environment.
