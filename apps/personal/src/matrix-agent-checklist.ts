export const matrixAgentRequestLimit = 2000;

export interface MatrixAgentChecklist {
  name: string;
  text: string;
}

export async function readMatrixAgentChecklist(file: Pick<File, "name" | "size" | "arrayBuffer">): Promise<MatrixAgentChecklist> {
  if (!/\.(txt|md)$/i.test(file.name) || /[/\\\u0000-\u001f\u007f]/u.test(file.name) || file.name.length > 255) {
    throw new Error("请选择 .txt 或 .md 清单");
  }
  if (file.size > matrixAgentRequestLimit * 4) throw new Error("清单正文和消息合计最多 2000 字符");
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer()); }
  catch { throw new Error("清单应使用 UTF-8 文本编码"); }
  if (!text.trim() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)) {
    throw new Error("请选择包含有效正文的文本清单");
  }
  if (matrixAgentRequestText("", { name: file.name, text }).length > matrixAgentRequestLimit) {
    throw new Error("清单正文和消息合计最多 2000 字符");
  }
  return { name: file.name, text };
}

export function matrixAgentRequestText(question: string, checklist?: MatrixAgentChecklist): string {
  const request = question.trim();
  if (!checklist) return request;
  const { name, text } = checklist;
  const fence = "`".repeat(Math.max(2, ...Array.from(`${name}\n${text}`.matchAll(/`+/g), match => match[0].length)) + 1);
  const preview = `参考清单正文\n\n${fence}\n文件 ${name}\n\n${text}${text.endsWith("\n") ? "" : "\n"}${fence}`;
  return request ? `${preview}\n\n${request}` : preview;
}
