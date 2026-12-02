# Changesets

Every user-visible change to a publishable package needs a changeset (`pnpm changeset`).
Packages are versioned independently. SDK-family packages (`contracts`, `sdk`, later `schema`, `ui`, ...) and the
runner release separately; the runner pins and announces the SDK/protocol ranges it accepts.
No release is published until the license decision (spec 17.07) and the release gates in 17.09 pass.
