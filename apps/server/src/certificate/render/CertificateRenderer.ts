import {
  type TemplateContent,
  type TemplateFieldValues,
  TemplateFieldTypeEnum,
  type TemplateValues,
  buildTemplateInputs,
  listCourseFieldIds,
  parseCourseFieldTemplateType,
} from '@cert-it/shared';
import {
  type BasePdf,
  type Font,
  type Plugin,
  type Plugins,
  type Schema,
  type Template,
  pt2mm,
} from '@pdfme/common';
import { generate } from '@pdfme/generator';
import { PDFDocument, type PDFPage } from '@pdfme/pdf-lib';
import { barcodes, image, text } from '@pdfme/schemas';
import {
  type MissingGlyphs,
  TemplateGlyphChecker,
} from '../../template/glyph/TemplateGlyphChecker';
import { listTextFields } from '../../template/TemplateTextField';
import type { PdfAttachment } from './PdfAttachment';

type CertificateRendererOptions = {
  /** The template with its base PDF bytes. */
  template: Template;
  /** Fonts by the SHA-256 text fields name them with, or null when there are no text fields. */
  fonts: Font | null;
  glyphs: TemplateGlyphChecker;
  /** The plugins of the template's field types. */
  plugins: Plugins;
  /** The base PDF's page, parsed once, or null to let pdfme parse the base PDF on each render. */
  basePage: PDFPage | null;
};

/** What a renderer reads to load a template version. */
export type CertificateRendererFiles = {
  /** Returns the bytes of a stored font, given its SHA-256. */
  readFont(sha256: string): Promise<Uint8Array<ArrayBuffer>>;
};

/** Renders the certificates of one template version, as the admin preview does in the browser. */
export class CertificateRenderer {
  // pdfme picks the plugin of a field by its type, so the text plugin is registered under ours
  protected static readonly Plugins: Plugins = {
    [TemplateFieldTypeEnum.ParticipantName]: CertificateRenderer.textPlugin(
      TemplateFieldTypeEnum.ParticipantName,
    ),
    [TemplateFieldTypeEnum.IssueDate]: CertificateRenderer.textPlugin(
      TemplateFieldTypeEnum.IssueDate,
    ),
    [TemplateFieldTypeEnum.QrCode]: barcodes.qrcode as Plugin<Schema>,
  };
  // hidden fields that attach files while pdfme builds the document, so it's saved once
  protected static readonly AttachmentType = 'certItAttachment';
  protected static readonly AttachmentFieldPrefix = '__certItAttachment';
  // a hidden first field that draws the base page parsed once, since pdfme parses it on every render
  protected static readonly BasePageType = 'certItBasePage';
  protected static readonly BasePageField = '__certItBasePage';

  protected readonly template: Template;

  protected readonly fonts: Font | null;

  protected readonly glyphs: TemplateGlyphChecker;

  protected readonly plugins: Plugins;

  protected readonly basePage: PDFPage | null;

  constructor(options: CertificateRendererOptions) {
    this.template = options.template;
    this.fonts = options.fonts;
    this.glyphs = options.glyphs;
    this.plugins = options.plugins;
    this.basePage = options.basePage;
  }

  /**
   * Loads a template and the fonts of its text fields, reading each font and the base PDF once.
   *
   * @throws {Error} If a font or the base PDF can't be read or parsed.
   */
  public static async load(
    template: TemplateContent,
    basePdf: Uint8Array<ArrayBuffer>,
    files: CertificateRendererFiles,
  ): Promise<CertificateRenderer> {
    const bytes = new Map<string, Uint8Array<ArrayBuffer>>();
    for (const { fontName } of listTextFields(template)) {
      if (!bytes.has(fontName))
        bytes.set(fontName, await files.readFont(fontName));
    }

    const glyphs = await TemplateGlyphChecker.load(template, (sha256) =>
      Promise.resolve(bytes.get(sha256)!),
    );
    // pdfme needs exactly one fallback font
    const fonts: Font = Object.fromEntries(
      [...bytes].map(([sha256, data], index) => [
        sha256,
        { data, fallback: index === 0 },
      ]),
    );

    return new CertificateRenderer({
      template: { ...template, basePdf } as Template,
      fonts: bytes.size > 0 ? fonts : null,
      glyphs,
      plugins: CertificateRenderer.pluginsFor(template),
      basePage: await CertificateRenderer.loadBasePage(basePdf),
    });
  }

  /** Returns the IDs of the course fields the template prints. */
  public getCourseFieldIds(): ReadonlySet<number> {
    return listCourseFieldIds(this.template);
  }

  /** Returns what each field of the template prints, by its name. */
  public inputsOf(
    values: TemplateValues,
    fields: TemplateFieldValues = {},
  ): Record<string, string> {
    return buildTemplateInputs(this.template.schemas, values, fields)[0] ?? {};
  }

  /** Returns the text fields whose text has characters their font can't draw; empty when the certificate can be rendered. */
  public findMissing(
    inputs: Readonly<Record<string, string>>,
  ): MissingGlyphs[] {
    return this.glyphs.findMissing(inputs);
  }

  /** Renders one certificate as PDF bytes, from {@link CertificateRenderer.inputsOf}, carrying the given attachments. */
  public async render(
    inputs: Readonly<Record<string, string>>,
    attachments: readonly PdfAttachment[] = [],
  ): Promise<Uint8Array> {
    const plugins: Plugins = { ...this.plugins };
    let { basePdf } = this.template;
    const before: Schema[] = [];
    if (this.basePage) {
      const { width, height } = this.basePage.getCropBox();
      basePdf = {
        width: pt2mm(width),
        height: pt2mm(height),
        padding: [0, 0, 0, 0],
      } satisfies BasePdf;
      before.push(
        CertificateRenderer.hiddenField(
          CertificateRenderer.BasePageField,
          CertificateRenderer.BasePageType,
        ),
      );
      plugins[CertificateRenderer.BasePageType] =
        CertificateRenderer.basePagePlugin(this.basePage);
    }

    const byName = new Map(
      attachments.map((attachment, index) => [
        `${CertificateRenderer.AttachmentFieldPrefix}${index}`,
        attachment,
      ]),
    );
    const after = [...byName.keys()].map((name) =>
      CertificateRenderer.hiddenField(name, CertificateRenderer.AttachmentType),
    );
    if (byName.size > 0) {
      plugins[CertificateRenderer.AttachmentType] =
        CertificateRenderer.attachmentPlugin(byName);
    }

    const [first = [], ...rest] = this.template.schemas;
    return generate({
      template: {
        ...this.template,
        basePdf,
        schemas: [[...before, ...first, ...after], ...rest],
      },
      inputs: [{ ...inputs }],
      plugins,
      options: this.fonts ? { font: this.fonts } : {},
    });
  }

  // a certificate has one page; pdfme copies the base page's links, which drawing it doesn't, so those stay with pdfme
  protected static async loadBasePage(
    basePdf: Uint8Array,
  ): Promise<PDFPage | null> {
    const [page] = (await PDFDocument.load(basePdf)).getPages();
    return page && !page.node.Annots()?.size() ? page : null;
  }

  protected static hiddenField(name: string, type: string): Schema {
    return { name, type, position: { x: 0, y: 0 }, width: 0, height: 0 };
  }

  // as pdfme draws a base page: embedded at its crop box, with the boxes of the output page
  protected static basePagePlugin(basePage: PDFPage): Plugin<Schema> {
    return {
      ...CertificateRenderer.textPlugin(CertificateRenderer.BasePageType),
      pdf: async ({ pdfDoc, page }) => {
        const { x, y, width, height } = basePage.getCropBox();
        const embedded = await pdfDoc.embedPage(basePage, {
          left: x,
          bottom: y,
          right: x + width,
          top: y + height,
        });
        page.drawPage(embedded);
        // exact, since the blank page's size went through millimetres
        page.setMediaBox(0, 0, width, height);
        page.setBleedBox(0, 0, width, height);
        page.setTrimBox(0, 0, width, height);
      },
    };
  }

  // each course field has a type of its own, so its plugin is added by the type
  protected static pluginsFor(template: TemplateContent): Plugins {
    const plugins: Plugins = { ...CertificateRenderer.Plugins };
    for (const field of template.schemas.flat()) {
      const course = parseCourseFieldTemplateType(field.type);
      if (!course || plugins[field.type]) continue;
      plugins[field.type] =
        course.kind === TemplateFieldTypeEnum.FieldText
          ? CertificateRenderer.textPlugin(field.type)
          : CertificateRenderer.imagePlugin(field.type);
    }
    return plugins;
  }

  protected static attachmentPlugin(
    attachments: ReadonlyMap<string, PdfAttachment>,
  ): Plugin<Schema> {
    // pdfme finds plugins by their panel's type and requires a ui, unused when generating
    return {
      ...CertificateRenderer.textPlugin(CertificateRenderer.AttachmentType),
      pdf: async ({ schema, pdfDoc }) => {
        const attachment = attachments.get(schema.name);
        if (!attachment) return;
        await pdfDoc.attach(attachment.content, attachment.name, {
          mimeType: attachment.mimeType,
          description: attachment.description,
        });
      },
    };
  }

  protected static imagePlugin(type: string): Plugin<Schema> {
    const plugin = image as unknown as Plugin<Schema>;

    return {
      ...plugin,
      propPanel: {
        ...plugin.propPanel,
        defaultSchema: {
          ...plugin.propPanel.defaultSchema,
          type,
        },
      },
    };
  }

  protected static textPlugin(type: string): Plugin<Schema> {
    const plugin = text as unknown as Plugin<Schema>;

    return {
      ...plugin,
      propPanel: {
        ...plugin.propPanel,
        defaultSchema: { ...plugin.propPanel.defaultSchema, type },
      },
    };
  }
}
