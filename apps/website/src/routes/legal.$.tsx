import { createFileRoute, notFound } from "@tanstack/react-router";
import type { ComponentProps } from "react";
import { docsMdxComponents } from "#/components/docs/mdx-components";
import { TopNav } from "#/components/top-nav";
import { legalSource } from "#/lib/docs-source";

const getPage = (splat: string | undefined) => legalSource.getPage(splat ? splat.split("/") : []);

// Docs typography, plus the plain Markdown the legal pages use and the docs never do.
const components = {
  ...docsMdxComponents,
  strong: (props: ComponentProps<"strong">) => (
    <strong className="font-semibold text-foreground" {...props} />
  ),
  hr: () => <hr className="my-6 border-border" />,
};

export const Route = createFileRoute("/legal/$")({
  loader: ({ params }) => {
    const page = getPage(params._splat);
    if (!page) throw notFound();
    return { title: page.data.title, description: page.data.description };
  },
  head: ({ loaderData }) => ({
    meta: loaderData
      ? [
          { title: `${loaderData.title} · MediaRef` },
          ...(loaderData.description
            ? [{ name: "description", content: loaderData.description }]
            : []),
        ]
      : [],
  }),
  component: LegalPage,
});

function LegalPage() {
  const { _splat } = Route.useParams();
  const { title, effectiveDate, body: Body } = getPage(_splat)!.data;
  return (
    <>
      <TopNav />
      <main className="container max-w-3xl pt-10 pb-20">
        <header className="flex flex-col gap-2 border-b border-border pb-6">
          <h1 className="text-2xl font-bold tracking-tight text-foreground">{title}</h1>
          <p className="text-sm text-muted-foreground">生效日期 Effective date：{effectiveDate}</p>
        </header>
        <div className="mt-6 flex flex-col gap-4 text-sm leading-6 text-muted-foreground">
          <Body components={components} />
        </div>
      </main>
    </>
  );
}
