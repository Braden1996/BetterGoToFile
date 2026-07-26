import * as vscode from "vscode";
import type { FileEntry } from "../workspace";
import { createFontIconDataUri } from "./font-icon-renderer";
import { loadIconThemeFonts, type LoadedIconFontSet } from "./icon-font-loader";
import { findIconThemeContribution, resolveIconThemeUri } from "./icon-theme-discovery";
import {
  isDefined,
  normalizeOptionalString,
  parseIconTheme,
  readAssociationMap,
  readIconDefinitions,
  readThemeOverride,
} from "./icon-theme-parser";
import { resolveThemeIconMatch } from "./icon-matcher";
import { type LanguageAssociationResolver } from "./language-association-resolver";
import { loadLanguageAssociationResolver } from "./language-association-discovery";
import {
  createGitignoredFileIconPath,
  resolveRelativeUriFromFile,
  toGitignoredInlineIconPath,
  toInlineIconPath,
} from "./icon-uri";
import type {
  FileIconResolver,
  IconDefinition,
  IconThemeData,
  IconThemeOverride,
  InlineIconPath,
} from "./types";

interface CachedFileIconResolver {
  readonly key: string;
  readonly promise: Promise<FileIconResolver | undefined>;
}

let cachedFileIconResolver: CachedFileIconResolver | undefined;

export async function loadFileIconResolver(
  log?: (message: string) => void,
): Promise<FileIconResolver | undefined> {
  const key = createFileIconResolverCacheKey();

  if (cachedFileIconResolver?.key === key) {
    return cachedFileIconResolver.promise;
  }

  const promise = loadFileIconResolverUncached(log);
  cachedFileIconResolver = { key, promise };

  return promise;
}

async function loadFileIconResolverUncached(
  log?: (message: string) => void,
): Promise<FileIconResolver | undefined> {
  let themeId: string | undefined;

  try {
    themeId = vscode.workspace.getConfiguration("workbench").get<string>("iconTheme");
    log?.(`workbench.iconTheme=${themeId ?? "<unset>"}`);

    if (!themeId) {
      log?.("No active file icon theme is configured.");
      return undefined;
    }

    const contribution = findIconThemeContribution(themeId);

    if (!contribution) {
      log?.(`No installed extension contributes icon theme '${themeId}'.`);
      return undefined;
    }

    const themeUri = await resolveIconThemeUri(
      contribution.extension,
      contribution.iconTheme.path,
      log,
    );
    log?.(
      `Using icon theme '${themeId}' from ${contribution.extension.id} at ${themeUri.toString(true)}`,
    );

    const themeFileContent = await vscode.workspace.fs.readFile(themeUri);
    const parsedTheme = parseIconTheme(themeFileContent);

    if (!parsedTheme) {
      log?.(`Theme file '${themeUri.toString(true)}' did not parse as an icon theme.`);
      return undefined;
    }

    const iconDefinitions = readIconDefinitions(parsedTheme.iconDefinitions);
    let iconFonts: LoadedIconFontSet = { byId: new Map() };

    if (hasFontIconDefinitions(iconDefinitions)) {
      try {
        iconFonts = await loadIconThemeFonts(themeUri, parsedTheme.fonts, log);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);

        log?.(`Could not initialize icon-font support: ${message}`);
      }
    }

    log?.(`Loaded icon theme '${themeId}' successfully.`);
    return new ConfiguredFileIconResolver(
      themeUri,
      parsedTheme,
      iconDefinitions,
      iconFonts,
      vscode.window.activeColorTheme.kind,
      loadLanguageAssociationResolver(log),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log?.(`Failed to load icon theme '${themeId ?? "<unset>"}': ${message}`);

    return undefined;
  }
}

function createFileIconResolverCacheKey(): string {
  const workbenchConfig = vscode.workspace.getConfiguration("workbench");
  const fileConfig = vscode.workspace.getConfiguration("files");
  const themeId = workbenchConfig.get<string>("iconTheme") ?? "";
  const associations = fileConfig.get<Record<string, string>>("associations") ?? {};

  return `${themeId}\0${vscode.window.activeColorTheme.kind}\0${JSON.stringify(associations)}`;
}

class ConfiguredFileIconResolver implements FileIconResolver {
  private readonly defaultFileIconId?: string;
  private readonly fileExtensions: ReadonlyMap<string, string>;
  private readonly fileNames: ReadonlyMap<string, string>;
  private readonly languageIds: ReadonlyMap<string, string>;
  private readonly lightOverride?: IconThemeOverride;
  private readonly highContrastOverride?: IconThemeOverride;
  private readonly iconPathCache = new Map<string, InlineIconPath | null>();
  private readonly gitignoredIconPathCache = new Map<string, InlineIconPath>();

  constructor(
    private readonly themeUri: vscode.Uri,
    themeData: IconThemeData,
    private readonly iconDefinitions: ReadonlyMap<string, IconDefinition>,
    private readonly iconFonts: LoadedIconFontSet,
    private readonly colorThemeKind: vscode.ColorThemeKind,
    private readonly languageAssociationResolver: LanguageAssociationResolver,
  ) {
    this.defaultFileIconId = normalizeOptionalString(themeData.file);
    this.fileExtensions = readAssociationMap(themeData.fileExtensions);
    this.fileNames = readAssociationMap(themeData.fileNames);
    this.languageIds = readAssociationMap(themeData.languageIds);
    this.lightOverride = readThemeOverride(themeData.light);
    this.highContrastOverride = readThemeOverride(themeData.highContrast);
  }

  resolve(entry: FileEntry): vscode.IconPath | undefined {
    const match = this.resolveIconMatch(entry);

    if (!match) {
      return undefined;
    }

    return this.getIconPath(match.iconId);
  }

  resolveGitignored(entry: FileEntry): vscode.IconPath {
    const match = this.resolveIconMatch(entry);

    if (!match) {
      return createGitignoredFileIconPath();
    }

    return this.getGitignoredIconPath(match.iconId);
  }

  describe(entry: FileEntry): string {
    const match = this.resolveIconMatch(entry);

    if (!match) {
      return `${entry.relativePath}: no icon match, falling back`;
    }

    const iconDefinition = this.iconDefinitions.get(match.iconId);
    const iconPath = this.getIconPath(match.iconId);

    return [
      `path=${entry.relativePath}`,
      `iconId=${match.iconId}`,
      `source=${match.source}`,
      ...(match.languageId ? [`languageId=${match.languageId}`] : []),
      `definition=${describeIconDefinition(iconDefinition)}`,
      `customIcon=${iconPath ? "yes" : "no"}`,
    ].join(", ");
  }

  private resolveIconMatch(entry: FileEntry) {
    return resolveThemeIconMatch(entry, {
      defaultFileIconId: this.defaultFileIconId,
      fileExtensions: this.fileExtensions,
      fileNames: this.fileNames,
      languageIds: this.languageIds,
      overrides: this.getActiveOverrides(),
      resolveLanguageId: this.languageAssociationResolver.resolve.bind(
        this.languageAssociationResolver,
      ),
    });
  }

  private getActiveOverrides(): readonly IconThemeOverride[] {
    if (
      this.colorThemeKind === vscode.ColorThemeKind.HighContrast ||
      this.colorThemeKind === vscode.ColorThemeKind.HighContrastLight
    ) {
      return [this.highContrastOverride].filter(isDefined);
    }

    if (this.colorThemeKind === vscode.ColorThemeKind.Light) {
      return [this.lightOverride].filter(isDefined);
    }

    return [];
  }

  private getIconPath(iconId: string): InlineIconPath | undefined {
    const cachedIconPath = this.iconPathCache.get(iconId);

    if (cachedIconPath !== undefined) {
      return cachedIconPath ?? undefined;
    }

    const iconDefinition = this.iconDefinitions.get(iconId);

    if (!iconDefinition) {
      this.iconPathCache.set(iconId, null);
      return undefined;
    }

    const iconPath = this.createIconPath(iconDefinition);

    this.iconPathCache.set(iconId, iconPath ?? null);

    return iconPath;
  }

  private createIconPath(iconDefinition: IconDefinition): InlineIconPath | undefined {
    if (iconDefinition.iconPath) {
      const iconUri = resolveRelativeUriFromFile(this.themeUri, iconDefinition.iconPath);

      return toInlineIconPath(iconUri);
    }

    if (!iconDefinition.fontCharacter) {
      return undefined;
    }

    const fontId = iconDefinition.fontId ?? this.iconFonts.defaultId;
    const loadedFont = fontId ? this.iconFonts.byId.get(fontId) : undefined;

    if (!loadedFont) {
      return undefined;
    }

    const dataUri = createFontIconDataUri(
      loadedFont,
      iconDefinition.fontCharacter,
      iconDefinition.fontColor,
      iconDefinition.fontSize,
    );

    return dataUri ? toInlineIconPath(vscode.Uri.parse(dataUri)) : undefined;
  }

  private getGitignoredIconPath(iconId: string): InlineIconPath {
    const cachedIconPath = this.gitignoredIconPathCache.get(iconId);

    if (cachedIconPath) {
      return cachedIconPath;
    }

    const iconPath = toGitignoredInlineIconPath(this.getIconPath(iconId));
    this.gitignoredIconPathCache.set(iconId, iconPath);

    return iconPath;
  }
}

function describeIconDefinition(definition: IconDefinition | undefined): string {
  if (definition?.iconPath) {
    return definition.iconPath;
  }

  if (definition?.fontCharacter) {
    return `font:${definition.fontId ?? "<default>"}/${definition.fontCharacter.codePointAt(0)?.toString(16) ?? "?"}`;
  }

  return "<missing>";
}

function hasFontIconDefinitions(definitions: ReadonlyMap<string, IconDefinition>): boolean {
  for (const definition of definitions.values()) {
    if (definition.fontCharacter) {
      return true;
    }
  }

  return false;
}
