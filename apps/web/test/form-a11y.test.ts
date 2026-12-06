import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { StepUpDialog } from '../src/components/StepUpDialog'
import { BootstrapPage, LoginPage } from '../src/pages/LoginPage'

const srcRoot = fileURLToPath(new URL('../src', import.meta.url))

function listTsxFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listTsxFiles(full))
    else if (full.endsWith('.tsx')) out.push(full)
  }
  return out
}

describe('Form accessibility across all web components and pages', () => {
  it('gives every input, select, and textarea an id and name, pairs every label htmlFor, and includes a non-hidden-type username field in every password form', () => {
    const violations: string[] = []

    for (const file of listTsxFiles(srcRoot)) {
      const src = readFileSync(file, 'utf8')
      const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
      const controlIds = new Set<string>()

      const readAttrs = (node: ts.JsxOpeningElement | ts.JsxSelfClosingElement) => {
        const attrs = new Map<string, string | true>()
        for (const prop of node.attributes.properties) {
          if (!ts.isJsxAttribute(prop) || !ts.isIdentifier(prop.name)) continue
          const key = prop.name.text
          if (!prop.initializer) attrs.set(key, true)
          else if (ts.isStringLiteral(prop.initializer)) attrs.set(key, prop.initializer.text)
          else attrs.set(key, prop.initializer.getText(sf))
        }
        return attrs
      }

      const inspect = (node: ts.Node) => {
        if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
          const tag = node.tagName.getText(sf)
          const attrs = readAttrs(node)
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
          if (tag === 'input' || tag === 'select' || tag === 'textarea') {
            if (!attrs.has('id')) violations.push(`${file}:${line} <${tag}> missing id`)
            if (!attrs.has('name')) violations.push(`${file}:${line} <${tag}> missing name`)
            const idAttr = attrs.get('id')
            if (typeof idAttr === 'string') controlIds.add(idAttr)
            if (tag === 'input' && attrs.get('type') === 'hidden' && attrs.get('autoComplete') === 'username') {
              violations.push(`${file}:${line} username input uses type="hidden" instead of hidden text input`)
            }
          }
          if (tag === 'label' && !attrs.has('htmlFor')) {
            violations.push(`${file}:${line} <label> missing htmlFor`)
          }
        }
        if (ts.isJsxElement(node) && node.openingElement.tagName.getText(sf) === 'form') {
          const text = node.getText(sf)
          if (text.includes('type="password"') || text.includes("type='password'")) {
            const hasUsernameText = /autoComplete=["']username["']/.test(text)
              && !/type=["']hidden["'][^>]*autoComplete=["']username["']/.test(text)
            if (!hasUsernameText) {
              const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
              violations.push(`${file}:${line} password <form> missing text username field with autoComplete="username"`)
            }
          }
        }
        ts.forEachChild(node, inspect)
      }
      inspect(sf)

      const checkLabelMatches = (node: ts.Node) => {
        if (ts.isJsxOpeningElement(node) && node.tagName.getText(sf) === 'label') {
          for (const prop of node.attributes.properties) {
            if (ts.isJsxAttribute(prop) && ts.isIdentifier(prop.name) && prop.name.text === 'htmlFor' && prop.initializer) {
              const val = ts.isStringLiteral(prop.initializer) ? prop.initializer.text : prop.initializer.getText(sf)
              if (!controlIds.has(val)) {
                const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
                violations.push(`${file}:${line} <label htmlFor=${val}> does not match a control id`)
              }
            }
          }
        }
        ts.forEachChild(node, checkLabelMatches)
      }
      checkLabelMatches(sf)
    }

    expect(violations).toEqual([])
  })

  it('renders StepUpDialog with hidden text username for TOTP mode and zero inputs for Passkey-only mode', () => {
    const qc = new QueryClient()
    qc.setQueryData(['auth-account'], { id: 'u1', username: 'admin', createdAt: '2026-11-24T00:00:00.000Z' })

    const closedHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(StepUpDialog, {
          status: { mfaRequired: true, hasUser: true, authenticated: true, stepUp: false, totpEnabled: true, passkeyCount: 0 },
          onOpenSecurity: () => {},
        }),
      ),
    )
    expect(closedHtml).not.toContain('<input')

    const totpHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(StepUpDialog, {
          status: { mfaRequired: true, hasUser: true, authenticated: true, stepUp: false, totpEnabled: true, passkeyCount: 0 },
          onOpenSecurity: () => {},
          initialOpen: true,
        }),
      ),
    )
    expect(totpHtml).toMatch(/<input\b[^>]*type="text"[^>]*autoComplete="username"[^>]*hidden=""[^>]*name="username"[^>]*value="admin"/i)
    expect(totpHtml).toContain('name="current_password"')
    expect(totpHtml).toContain('name="totp"')
    expect(totpHtml).toMatch(/<label for="([^"]+)">当前密码<input id="\1"/)
    expect(totpHtml).toMatch(/<label for="([^"]+)">TOTP 验证码<input id="\1"/)

    const passkeyHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(StepUpDialog, {
          status: { mfaRequired: true, hasUser: true, authenticated: true, stepUp: false, totpEnabled: true, passkeyCount: 1 },
          onOpenSecurity: () => {},
          initialOpen: true,
        }),
      ),
    )
    expect(passkeyHtml).not.toContain('<input')
  })

  it('renders LoginPage and BootstrapPage with matching label for/id, name, and autoComplete attributes', () => {
    const qc = new QueryClient()
    const loginHtml = renderToStaticMarkup(
      createElement(QueryClientProvider, { client: qc }, createElement(LoginPage, { onDone: () => {} })),
    )
    expect(loginHtml).toContain('name="username"')
    expect(loginHtml).toMatch(/autocomplete="username"/i)
    expect(loginHtml).toContain('name="password"')
    expect(loginHtml).toMatch(/autocomplete="current-password"/i)
    expect(loginHtml).toMatch(/<label for="([^"]+)">用户名<input id="\1"/)
    expect(loginHtml).toMatch(/<label for="([^"]+)">密码<input id="\1"/)

    const bootstrapHtml = renderToStaticMarkup(
      createElement(QueryClientProvider, { client: qc }, createElement(BootstrapPage, { onDone: () => {} })),
    )
    expect(bootstrapHtml).toContain('name="username"')
    expect(bootstrapHtml).toContain('name="password"')
    expect(bootstrapHtml).toContain('name="confirm_password"')
    expect(bootstrapHtml).toMatch(/autocomplete="new-password"/i)
    expect(bootstrapHtml).toMatch(/<label for="([^"]+)">用户名<input id="\1"/)
  })
})
