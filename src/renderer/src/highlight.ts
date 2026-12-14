// Colours code for the chat's code blocks (components/RichBlocks.tsx). highlight.js
// only reads the text and marks its pieces; nothing is run. The result is read back
// into plain pieces (src/shared/richBlocks.ts: parseHighlighted), never put into the
// page as HTML. Only the languages below are included, to keep the window small.

import hljs from 'highlight.js/lib/core'
import bash from 'highlight.js/lib/languages/bash'
import c from 'highlight.js/lib/languages/c'
import cpp from 'highlight.js/lib/languages/cpp'
import csharp from 'highlight.js/lib/languages/csharp'
import css from 'highlight.js/lib/languages/css'
import diff from 'highlight.js/lib/languages/diff'
import dockerfile from 'highlight.js/lib/languages/dockerfile'
import dos from 'highlight.js/lib/languages/dos'
import go from 'highlight.js/lib/languages/go'
import graphql from 'highlight.js/lib/languages/graphql'
import ini from 'highlight.js/lib/languages/ini'
import java from 'highlight.js/lib/languages/java'
import javascript from 'highlight.js/lib/languages/javascript'
import json from 'highlight.js/lib/languages/json'
import kotlin from 'highlight.js/lib/languages/kotlin'
import lua from 'highlight.js/lib/languages/lua'
import markdown from 'highlight.js/lib/languages/markdown'
import php from 'highlight.js/lib/languages/php'
import powershell from 'highlight.js/lib/languages/powershell'
import python from 'highlight.js/lib/languages/python'
import ruby from 'highlight.js/lib/languages/ruby'
import rust from 'highlight.js/lib/languages/rust'
import scss from 'highlight.js/lib/languages/scss'
import sql from 'highlight.js/lib/languages/sql'
import swift from 'highlight.js/lib/languages/swift'
import typescript from 'highlight.js/lib/languages/typescript'
import xml from 'highlight.js/lib/languages/xml'
import yaml from 'highlight.js/lib/languages/yaml'
import { MAX_HIGHLIGHT_CHARS, highlightLanguageOf, parseHighlighted, type CodePiece } from '../../shared/richBlocks'

const languages = { bash, c, cpp, csharp, css, diff, dockerfile, dos, go, graphql, ini, java, javascript, json, kotlin, lua, markdown, php, powershell, python, ruby, rust, scss, sql, swift, typescript, xml, yaml }
for (const [name, def] of Object.entries(languages)) hljs.registerLanguage(name, def)

// The code as coloured pieces, or null (unknown language, too long, or it didn't work): then it's shown plain.
export function highlightCode(code: string, lang: string): CodePiece[] | null {
  const name = highlightLanguageOf(lang)
  if (!name || code.length > MAX_HIGHLIGHT_CHARS || !hljs.getLanguage(name)) return null
  try {
    return parseHighlighted(hljs.highlight(code, { language: name, ignoreIllegals: true }).value)
  } catch {
    return null
  }
}
