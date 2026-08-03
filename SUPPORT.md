# Support

Please [open an issue](https://github.com/trungnt13/ai-statusbar/issues) with:

- extension version and VS Code version;
- operating system and whether the workspace is local, remote, trusted, multi-root, virtual, or untitled;
- the affected status item and relevant settings (especially the two update intervals);
- a concise reproduction and any error text from the status-bar tooltip or **Developer: Toggle Developer Tools** console.

Do not include secrets, access tokens, private source, or sensitive repository paths.

The extension reads workspace Git state and local agent processes. It does not support virtual or untitled roots for Git/process metrics, and process discovery depends on the utilities exposed by the current VS Code extension host and operating system. See the [README](README.md) for the current behavior and limitations.
