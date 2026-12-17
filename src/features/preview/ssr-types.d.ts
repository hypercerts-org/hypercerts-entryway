declare module "#entryway-ssr/preview" {
  export interface RenderedHtml {
    body: string;
    head: string;
  }
  export function renderPreviewIndex(
    props: Record<string, unknown>,
  ): RenderedHtml;
}
