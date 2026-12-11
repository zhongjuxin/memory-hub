/**
 * 遍历策略之一：走平台**层级接口**展开目录树（父 → 子）。
 *
 * 适用：平台提供"取某节点直接子级"的接口（iWiki 的 getSpacePageTree）。
 * 特点：结构完整；但接口是逐层的，大空间递归次数多、耗时长。
 */

import type { RemotePageRef, SourceContext } from "../../../types.js";
import { getSpacePageTree, type IWikiTreeNode } from "../mcp-client.js";

/** 递归深度上限，防异常数据无限展开。 */
const MAX_DEPTH = 20;
const MAX_NODES = 1000;
// Never return a partial hierarchy as a successful enumeration.
const incomplete = (reason: string): never => { throw new Error(`IWIKI_ENUMERATION_INCOMPLETE_${reason}`); };

/**
 * 递归展开整棵树（BFS），返回扁平列表。
 *
 * 保留目录标记：has_children=true 的节点为目录（不可单独导入）。
 */
export async function crawlTree(
  ctx: SourceContext,
  roots: IWikiTreeNode[],
): Promise<RemotePageRef[]> {
  const out: RemotePageRef[] = [];
  const visited = new Set<number>();

  interface Todo {
    nodes: IWikiTreeNode[];
    parentId: number | null;
    parentPath: string;
    depth: number;
  }
  const queue: Todo[] = [{ nodes: roots, parentId: null, parentPath: "", depth: 0 }];

  while (queue.length > 0) {
    const { nodes, parentId, parentPath, depth } = queue.shift()!;
    ctx.signal?.throwIfAborted();
    await ctx.assertAuthorized?.();
    if (depth > MAX_DEPTH) incomplete("DEPTH_LIMIT");

    for (const node of nodes) {
      if (!node || typeof node !== "object") incomplete("MALFORMED_NODE");
      const docid = Number(node.docid);
      if (!Number.isSafeInteger(docid) || docid <= 0 || typeof node.has_children !== "boolean") incomplete("MALFORMED_NODE");
      // Unknown child status is not a leaf, even on the last observed level.
      if (visited.has(docid)) incomplete("DUPLICATE_OR_CYCLE");
      if (visited.size >= MAX_NODES) incomplete("NODE_LIMIT");
      visited.add(docid);

      const title = node.title || String(docid);
      const path = parentPath ? `${parentPath}/${title}` : title;
      const isDir = node.has_children === true;

      out.push({
        externalId: String(docid),
        title,
        path,
        parentId: parentId === null ? null : String(parentId),
        isDir,
      });

      if (isDir) {
        // 逐层拉取子级（API 只返回直接子级）
        const children = await getSpacePageTree(ctx, docid);
        ctx.signal?.throwIfAborted();
        await ctx.assertAuthorized?.();
        if (children.length > 0) {
          queue.push({ nodes: children, parentId: docid, parentPath: path, depth: depth + 1 });
        }
      }
    }
  }
  return out;
}
