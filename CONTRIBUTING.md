# Contributing

1. Fork the repository and create a focused branch.
2. Install dependencies with `npm ci`.
3. Run the checks before opening a pull request:

   ```sh
   npm run check
   npm run build
   npm run package:vsix -- --out /tmp/ai-statusbar.vsix
   ```

Keep changes focused on the extension's status-bar metrics, refresh scheduling, configuration, and documentation. Do not commit generated `out/` files, VSIX packages, secrets, or dependency changes unrelated to the change.
