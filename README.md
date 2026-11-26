This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.

## LLM tracing (LangSmith)

The chat route (`app/api/openai/route.ts`) is traced with [LangSmith](https://smith.langchain.com). Tracing is off unless these are set (locally in `.env`, on Vercel in the project's environment variables):

```bash
LANGSMITH_TRACING=true
LANGSMITH_API_KEY=lsv2_...
LANGSMITH_PROJECT=shasn-ai   # optional, defaults to "default"
# LANGSMITH_ENDPOINT=https://eu.api.smith.langchain.com   # only for an EU workspace
```

Each question is one `shasn-chat` trace with three steps under it:
- `embed-question`: the OpenAI embedding of the question, with its token count.
- `retrieve-rules`: the 10 rulebook chunks Astra returned, with their similarity scores.
- `ChatOpenAI`: the GPT-4 call, with the full prompt, the streamed answer, tokens and cost.

The trace is uploaded before the response stream closes (waiting at most 2 s), because a serverless function can be frozen as soon as its response ends.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.
