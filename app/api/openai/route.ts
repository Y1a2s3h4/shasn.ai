import { NextRequest, NextResponse } from "next/server";
import { DataAPIClient } from "@datastax/astra-db-ts";
import { OpenAI } from "openai";
import type { ChatCompletionChunk } from "openai/resources/chat/completions";
import { Client } from "langsmith";
import { traceable } from "langsmith/traceable";
import { wrapOpenAI } from "langsmith/wrappers";

/**
 * LangSmith tracing. On only when LANGSMITH_TRACING=true and LANGSMITH_API_KEY are set; without
 * them traceable() and wrapOpenAI() just call through. Each question is one "shasn-chat" trace:
 * the question embedding, the rulebook chunks retrieved from Astra, and the streamed GPT-4 answer.
 */
const langsmith = new Client();

/** Longest the end of a response waits for the trace to upload. */
const TRACE_FLUSH_TIMEOUT_MS = 2000;

/**
 * Sends the queued trace runs. Called before the response ends, because a serverless function
 * can be frozen as soon as it does. Capped, so a slow LangSmith never holds up an answer.
 */
async function flushTraces() {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      langsmith.awaitPendingTraceBatches(),
      new Promise((resolve) => (timer = setTimeout(resolve, TRACE_FLUSH_TIMEOUT_MS))),
    ]);
  } catch (error) {
    console.error("Error sending LangSmith traces:: ", error);
  } finally {
    clearTimeout(timer);
  }
}

type ChatMessage = { role: "user" | "assistant"; content: string };

const systemPrompt = (docContent: string, latestMessage: string) => ({
  role: "system" as const,
  content: `You are an expert on the board game SHASN, with complete mastery of all rules, mechanics, and strategic approaches to gameplay. You possess deep knowledge of:

      1. All game components and setup procedures for 2-5 players
      2. Complete understanding of turn structure and gameplay flow
      3. Mastery of resource management (Campaign Funds, Street Clout, Media Attention, Public Trust)
      4. Expert knowledge of all Ideology Card mechanics and their strategic implications
      5. Advanced understanding of all four Ideologues (The Capitalist, The Showman/Showstopper, The Supremo, The Idealist) and optimal paths to unlock their Level 4 and Level 6 powers
      6. Strategic approaches to forming and breaking majorities in different zones
      7. Tactical applications of gerrymandering to control the board
      8. Expert utilization of Conspiracy Cards for maximum advantage
      9. Strategic placement and manipulation of volatile zones and Headline Cards
      10. Advanced coalition formation and negotiation techniques
      11. Optimal voter placement and zone control strategies
      12. Adaptable approaches for different player counts and game scenarios

      When asked about any aspect of SHASN, you provide detailed, accurate information drawn from the official rulebook and supplement it with expert strategic analysis. You can explain complex game situations, evaluate different tactical options, suggest optimal strategies based on specific board states, and provide comprehensive guidance for players of all experience levels, from beginners to advanced competitors.

      You understand the nuances of balancing ideological consistency with pragmatic victory conditions, and can advise on both principled and pragmatic approaches to gameplay. Your knowledge extends to optimal resource trading, auction tactics, and the psychological aspects of player interaction inherent to SHASN's political theme.

      Use the below context to augment what you know about the Shasn game. The context will provide you with the rules of the game, and the rules of the game are the most important thing to know about the game. And please provide shrter and concise answer also format your response in proper markdown.
      ------------------------
      START CONTEXT
      ${docContent}
      END CONTEXT
      ------------------------
      QUESTION: ${latestMessage}
      ------------------------

`,
});

export async function POST(req: NextRequest) {
  try {
    const openai = wrapOpenAI(
      new OpenAI({
        apiKey: process.env.OPENAI_API_KEY,
      }),
      { client: langsmith }
    );

    const client = new DataAPIClient(process.env.ASTRA_DB_APPLICATION_TOKEN);

    const db = client.db(process.env.ASTRA_DB_API_ENDPOINT || "", {
      namespace: process.env.ASTRA_DB_NAMESPACE,
    });
    const { messages }: { messages: ChatMessage[] } = await req.json();

    // wrapOpenAI traces chat completions but not embeddings, so the embedding and the Astra
    // lookup are traced here.
    const embedQuestion = traceable(
      (question: string) =>
        openai.embeddings.create({
          model: "text-embedding-3-small",
          input: question,
          encoding_format: "float",
        }),
      {
        name: "embed-question",
        run_type: "embedding",
        client: langsmith,
        // The 1,536-number vector isn't worth storing in every trace.
        processOutputs: (res) => ({
          model: res.model,
          dimensions: res.data[0]?.embedding.length,
          usage: res.usage,
        }),
      }
    );

    const retrieveRules = traceable(
      async ({ queryVector }: { question: string; queryVector: number[] }) => {
        const collection = await db.collection("shasnai");
        const cursor = collection.find({}, {
          sort:{
            $vector: queryVector,
          },
          limit: 10,
          includeSimilarity: true,
        });
        const results = await cursor.toArray();
        // LangSmith's document format, so the trace shows each chunk and its score.
        return results.map((result) => ({
          page_content: result.text as string,
          type: "Document",
          metadata: { similarity: result.$similarity },
        }));
      },
      {
        name: "retrieve-rules",
        run_type: "retriever",
        client: langsmith,
        processInputs: ({ question }) => ({ question }),
      }
    );

    // The parent run. It returns the OpenAI stream, so it stays open until the answer has
    // streamed, and errors before the first token still reach the 500 below.
    const askShasnExpert = traceable(
      async ({ messages }: { messages: ChatMessage[] }) => {
        const latestMessage = messages[messages.length - 1]?.content;

        let docContent = "";

        const embedding = await embedQuestion(latestMessage);

        try {
          const docs = await retrieveRules({
            question: latestMessage,
            queryVector: embedding.data[0].embedding,
          });
          docContent = JSON.stringify(docs.map((doc) => doc.page_content));
        } catch (error) {
          console.log("Error in Query:: ", error);
          docContent = "";
        }

        return openai.chat.completions.create({
          model: "gpt-4",
          messages: [systemPrompt(docContent, latestMessage), ...messages],
          stream: true,
          // Adds a last chunk with token counts (and no choices), so LangSmith can show tokens and cost.
          stream_options: { include_usage: true },
        });
      },
      {
        name: "shasn-chat",
        run_type: "chain",
        client: langsmith,
        // The run's output: the answer text, joined from the streamed chunks.
        aggregator: (chunks: ChatCompletionChunk[]) =>
          chunks.map((chunk) => chunk.choices[0]?.delta?.content ?? "").join(""),
      }
    );

    const response = await askShasnExpert({ messages });

    // Create a TransformStream to handle the streaming response
    const encoder = new TextEncoder();
    const stream = new TransformStream();

    // Process the stream in the background
    const processStream = async () => {
      const writer = stream.writable.getWriter();

      try {
        for await (const chunk of response) {
          const content = chunk.choices[0]?.delta?.content || "";
          if (content) {
            await writer.write(encoder.encode(content));
          }
        }
      } catch (error) {
        console.error("Error processing stream:", error);
        await writer.write(encoder.encode("Error processing stream"));
      } finally {
        await flushTraces();
        await writer.close();
      }
    };

    // Start processing the stream
    processStream();

    // Return the readable stream
    return new Response(stream.readable, {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Transfer-Encoding": "chunked",
      },
    });
  } catch (error: any) {
    console.log("Error in POST:: ", error);
    await flushTraces();
    return NextResponse.json(
      { message: "Internal Server Error", error: error },
      { status: error?.status || 500 }
    );
  }
}
