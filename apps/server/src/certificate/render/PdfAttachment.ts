/** A file a rendered PDF carries as an attachment. */
export type PdfAttachment = {
  readonly name: string;
  readonly content: Uint8Array;
  readonly mimeType: string;
  readonly description: string;
};
