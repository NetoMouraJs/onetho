import type { ExternalEditorId } from './types'
import { openInExternalEditor as openInExternalEditorInvoke } from './tauri'

export function isExternalEditorId(value: unknown): value is ExternalEditorId {
  return value === 'vscode' || value === 'cursor'
}

export function externalEditorNameKey(
  editor: ExternalEditorId,
): 'externalEditor.vscode.name' | 'externalEditor.cursor.name' {
  return editor === 'cursor' ? 'externalEditor.cursor.name' : 'externalEditor.vscode.name'
}

export async function openInExternalEditor(path: string, editor: ExternalEditorId): Promise<void> {
  await openInExternalEditorInvoke(path, editor)
}
