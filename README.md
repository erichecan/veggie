# Veggie

![Veggie stock and operations workspace](assets/readme/veggie-hero.svg)

> A working console for the daily movement of goods, orders, and stock.

Veggie is a web application for managing operational workflows around inventory and fulfillment. The repository includes a Next.js application, database tooling, and focused workflows for receiving, purchasing, returns, printing, and delivery operations.

## Run locally

Requires Node.js, PostgreSQL, and the environment values used by the app.

```bash
npm ci
npm run dev
```

Use `npm run build` to create a production build. Database setup and seed commands are available in `package.json`; choose the command that matches your environment before running it.

## Project notes

The app uses Next.js, Prisma, and TypeScript. Database and integration configuration belongs in local environment files and should not be committed.

## 工程方法

我做复杂系统坚持架构先行：先定边界与契约，再用类型检查、单元测试和 CI 持续验证规则；每一步都可检查，最后由人审阅实际结果。
