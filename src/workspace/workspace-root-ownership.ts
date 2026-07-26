import * as path from "node:path";

export function collectNestedWorkspaceRootRelativePaths(
  workspaceFolderPath: string,
  workspaceFolderPaths: readonly string[],
): readonly string[] {
  const normalizedWorkspaceFolderPath = path.resolve(workspaceFolderPath);
  const nestedRoots = workspaceFolderPaths.flatMap((candidatePath) => {
    const relativePath = path.relative(normalizedWorkspaceFolderPath, path.resolve(candidatePath));

    if (
      !relativePath ||
      relativePath === ".." ||
      relativePath.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relativePath)
    ) {
      return [];
    }

    return [normalizeRelativePath(relativePath)];
  });

  nestedRoots.sort(compareRelativePathsByDepth);

  const outermostNestedRoots: string[] = [];

  for (const nestedRoot of nestedRoots) {
    if (!isOwnedByNestedWorkspaceRoot(nestedRoot, outermostNestedRoots)) {
      outermostNestedRoots.push(nestedRoot);
    }
  }

  return outermostNestedRoots;
}

export function isOwnedByNestedWorkspaceRoot(
  relativePath: string,
  nestedWorkspaceRootRelativePaths: readonly string[],
): boolean {
  return (
    findOwningNestedWorkspaceRoot(relativePath, nestedWorkspaceRootRelativePaths) !== undefined
  );
}

export function findOwningNestedWorkspaceRoot(
  relativePath: string,
  nestedWorkspaceRootRelativePaths: readonly string[],
): string | undefined {
  for (const nestedRoot of nestedWorkspaceRootRelativePaths) {
    if (relativePath === nestedRoot || relativePath.startsWith(`${nestedRoot}/`)) {
      return nestedRoot;
    }
  }

  return undefined;
}

function compareRelativePathsByDepth(left: string, right: string): number {
  const depthDifference = countPathSegments(left) - countPathSegments(right);

  return depthDifference || left.localeCompare(right);
}

function countPathSegments(relativePath: string): number {
  let count = 1;

  for (let index = 0; index < relativePath.length; index += 1) {
    if (relativePath[index] === "/") {
      count += 1;
    }
  }

  return count;
}

function normalizeRelativePath(relativePath: string): string {
  return path.sep === "/" ? relativePath : relativePath.split(path.sep).join("/");
}
