---
sidebar_position: 1
---

# 🚀 Quick Start

This guide will help you get started with the Wegent platform quickly.

---

## 📋 Prerequisites

Before you begin, ensure your system has:

- **Docker** with its daemon running. Use `docker info` to confirm that you can connect.
- **Docker Compose** if you select Standard mode.

---

## ⚡ One-Click Start

```bash
curl -fsSL https://raw.githubusercontent.com/wecode-ai/Wegent/main/install.sh | bash
```

Then open http://localhost:3000 in your browser.

If you already have a Wegent checkout, you can also run `bash install.sh` from the repository root.

> In standard mode, `docker compose up -d` starts the knowledge retrieval service (Knowledge Runtime) together with the Backend. Optional: run `docker compose --profile rag up -d` when you need the bundled Elasticsearch storage.

---

## Run your first chat task

1. On your first visit, set a password for the initial administrator account, `admin`, and sign in.
2. Open **Settings → Models** and create a custom model. Enter the provider, model ID, API key, and Base URL if required. Click **Test Connection**, then save the model once the test passes. For the official DeepSeek API, select **OpenAI** and **Chat Completions**, use `https://api.deepseek.com` as the Base URL, and enter a model ID available to your account, such as `deepseek-flash`. [Model configuration](../user-guide/settings/configuring-models.md)
3. Start a conversation on the **Chat** page, select **Wegent Chat**, and pick the model you just saved in the composer. Send “Reply with exactly Hello, world!” and check the reply. [Task management](../user-guide/chat/managing-tasks.md)

---

## 📦 Built-in Agents

| Team | Purpose |
|------|---------|
| Wegent Chat (`wegent-chat`) | General AI assistant + Mermaid diagrams |
| translator | Multi-language translation |
| dev-team | Git workflow: branch → code → commit → PR |
| code-wiki-team | Codebase wiki documentation (frontend `RUNTIME_ENABLE_CODE_WIKI`) |

---

## 🏗️ Architecture

```
Frontend (Next.js) → Backend (FastAPI) → Executor Manager → Executors (ClaudeCode/Dify/Chat)
```

**Core Concepts:**
- **Ghost** (prompt) + **Shell** (environment) + **Model** = **Bot**
- Multiple **Bots** + **Collaboration Mode** = **Team**

---

## 📖 Next Steps

Congratulations on starting Wegent! Here's what to explore next:

### 📚 Learn More

- [Detailed Installation Guide](./installation.md) - Learn about production deployment
- [Core Concepts](../concepts/core-concepts.md) - Understand Ghost, Bot, Team, and more
- [Architecture Overview](../developer-guide/architecture.md) - Learn about Wegent's architecture

### 🎨 Create Custom Agents

- [Agent Settings](../user-guide/settings/agent-settings.md) - Configure agents, bots, prompts, and collaboration modes
- [Collaboration Models](../concepts/collaboration-models.md) - Learn about multi-bot collaboration

### 💻 Development & Extension

- [Development Setup](../developer-guide/setup.md) - Set up local development environment

---

## 🔧 Troubleshooting

### Service Failed to Start?

```bash
# View service logs
docker compose logs -f

# Restart services
docker compose restart
```

### Cannot Access Web Interface?

- Ensure port 3000 is not occupied
- Check if Docker containers are running: `docker compose ps`

### API Connection Failed?

- Ensure backend service is running
- Visit http://localhost:8000/api/docs to check API status

---

## 📞 Get Help

- 📖 [Full Documentation](../README.md)
- 🐛 [GitHub Issues](https://github.com/wecode-ai/wegent/issues)
- 💬 [Discord Community](https://discord.gg/MVzJzyqEUp)

---

<p align="center">Happy coding! 🎉</p>
