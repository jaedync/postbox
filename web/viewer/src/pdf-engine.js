// pdf_viewer.mjs reads the library from globalThis, so this module must run before it.
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';

globalThis.pdfjsLib = pdfjsLib;
export { pdfjsLib };
