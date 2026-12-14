// A small step for react-markdown (a rehype plugin): every element it draws from the Markdown source gets
// data-line-start and data-line-end, the source lines it came from (react-markdown's own node.position).
// The reader's comments (components/MarkdownReader.tsx) read them back to say which lines a selection sits in.
// Pure data, no window. Tests: tests/docComments.test.mjs.

interface HastNode {
  type: string
  properties?: Record<string, unknown>
  position?: { start?: { line?: number }; end?: { line?: number } }
  children?: HastNode[]
}

export default function rehypeLines() {
  return (tree: HastNode): void => {
    const walk = (node: HastNode): void => {
      const start = node.position?.start?.line
      const end = node.position?.end?.line
      if (node.type === 'element' && typeof start === 'number' && typeof end === 'number') {
        node.properties = { ...node.properties, dataLineStart: start, dataLineEnd: end }
      }
      for (const child of node.children ?? []) walk(child)
    }
    walk(tree)
  }
}
