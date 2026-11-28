import { fromJson, type DescMessage, type JsonValue, type MessageShape } from "@bufbuild/protobuf";
import { fromProtoMediaDocument, type MediaDocument } from "@media-ref/client";
import {
  GetCatalogDetailResponseSchema,
  GetMediaResponseSchema,
  type CatalogDetail,
  type GetMediaResponse,
} from "@media-ref/client/proto";
import { TooltipProvider } from "@media-ref/ui/components/tooltip";
import { mediaItemFrom } from "@media-ref/ui/lib/media";
import {
  type App as McpApp,
  useApp,
  useDocumentTheme,
  useHostStyles,
  type McpUiToolResultNotification,
} from "@modelcontextprotocol/ext-apps/react";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { MediaCardSkeleton, MediaCardTitle } from "./media-card.tsx";
import { catalogKey } from "./poster.ts";
import "./styles.css";

type Read<T> = { message: T } | { error: string };

/** A MediaRef tool result is the RPC response as protobuf JSON text, or a tool error. */
function read<D extends DescMessage>(
  result: McpUiToolResultNotification["params"],
  schema: D,
): Read<MessageShape<D>> {
  const text = result.content?.find((c) => c.type === "text")?.text;
  try {
    const json = JSON.parse(text ?? "null") as JsonValue;
    if (result.isError) return { error: (json as { message?: string }).message ?? "查询失败。" };
    return { message: fromJson(schema, json, { ignoreUnknownFields: true }) };
  } catch {
    return { error: "查询失败。" };
  }
}

/** The titles a response holds: one, or one per title when the ref matched several. */
function documentsOf(response: GetMediaResponse): MediaDocument[] {
  const docs = response.items.length ? response.items.map((i) => i.document) : [response.document];
  return docs.flatMap((d) => (d?.media ? [fromProtoMediaDocument(d)] : []));
}

/** get_media has no artwork or region; like the website, take them from the catalog entry. */
async function fetchDetail(app: McpApp, doc: MediaDocument): Promise<CatalogDetail | undefined> {
  const key = catalogKey(doc);
  if (!key) return undefined;
  const result = await app.callServerTool({ name: "get_catalog_detail", arguments: { key } });
  const detail = read(result, GetCatalogDetailResponseSchema);
  return "message" in detail ? detail.message.detail : undefined;
}

function App() {
  const [shown, setShown] = useState<Read<MediaDocument[]>>();
  const [details, setDetails] = useState<Record<string, CatalogDetail>>({});
  const [season, setSeason] = useState<number>();
  const { app, error } = useApp({
    appInfo: { name: "mediaref-media-card", version: "1.0.0" },
    capabilities: { availableDisplayModes: ["inline"] },
    onAppCreated: (created) => {
      // The season the model asked about opens first.
      created.ontoolinput = ({ arguments: args }) => {
        if (typeof args?.season === "number") setSeason(args.season);
      };
      created.ontoolresult = (result) => {
        const media = read(result, GetMediaResponseSchema);
        if (!("message" in media)) return setShown(media);
        const docs = documentsOf(media.message);
        setShown({ message: docs });
        for (const doc of docs) {
          fetchDetail(created, doc).then(
            (detail) => detail && setDetails((prev) => ({ ...prev, [doc.media.id]: detail })),
            () => {}, // the card works without artwork
          );
        }
      };
    },
  });
  useHostStyles(app, app?.getHostContext());
  const theme = useDocumentTheme();
  // The UI package's dark tokens hang off a `.dark` class; the host sends the theme.
  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
  }, [theme]);

  const note = (text: string) => (
    <p className="rounded-2xl border bg-background p-5 text-sm text-muted-foreground">{text}</p>
  );
  if (error) return note("无法连接到对话。");
  if (!shown) return <MediaCardSkeleton />;
  if ("error" in shown) return note(shown.error);
  return (
    <TooltipProvider>
      <main className="flex flex-col gap-3 font-sans text-foreground">
        {shown.message.map((doc) => (
          <MediaCardTitle
            key={doc.media.id}
            item={mediaItemFrom(doc.media.id, doc, details[doc.media.id] ?? null)!}
            requestedSeason={season}
            onOpen={(url) => void app?.openLink({ url })}
          />
        ))}
      </main>
    </TooltipProvider>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
