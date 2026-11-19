/**
 * Delivery & Installation acceptance form — Landscape A4.
 * Field worksheet the installer fills on site: each line is marked delivered
 * and/or installed, exceptions go in Observations, then the client and the
 * company sign. It is a paper form (boxes are blank); nothing is saved.
 */

import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';

export interface DeliveryFormLine {
  area?: string | null;
  position?: string | null;
  product_type?: string | null;
  description?: string | null;
  qty: number;
}

export interface DeliveryFormOptions {
  /** Proposal, quote, or sales order number shown under the title. */
  document_no: string;
  /** Shown under the document number, e.g. "Quote QT-00628". */
  reference?: string | null;
  customer_name?: string | null;
  contact_name?: string | null;
  email?: string | null;
  phone?: string | null;
  address?: string | null;
  /** Proposal / project description. */
  description?: string | null;
  salesperson?: string | null;
  valid_until?: string | null;
  dealerName?: string;
  date?: string | null;
  logoPngBase64?: string;
  logoWidthPx?: number;
  logoHeightPx?: number;
}

function fmtDate(iso?: string | null): string {
  if (!iso) return '';
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso.trim());
  if (dateOnly) return `${dateOnly[2]}/${dateOnly[3]}/${dateOnly[1]}`;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-US', { year: 'numeric', month: '2-digit', day: '2-digit' });
}

/** Map a quote/order line into a delivery row. Description follows the measurement form. */
export function toDeliveryFormLine(line: {
  area?: string | null;
  position?: string | null;
  product_type?: string | null;
  product_type_name?: string | null;
  collection_name?: string | null;
  variant_name?: string | null;
  name?: string | null;
  description?: string | null;
  catalog_color?: string | null;
  quantity?: number | null;
  qty?: number | null;
}): DeliveryFormLine {
  const isCatalog = String(line.product_type ?? '').trim().toLowerCase() === 'catalog';
  const fromName =
    isCatalog && line.name
      ? (line.catalog_color ? `${line.name} — ${line.catalog_color}` : line.name)
      : (!line.collection_name && !line.variant_name ? (line.name ?? null) : null);
  const description =
    (line.description && String(line.description).trim())
    || fromName
    || [line.collection_name, line.variant_name].filter(Boolean).join(' - ')
    || '—';

  return {
    area: line.area ?? null,
    position: line.position ?? null,
    product_type: line.product_type_name || line.product_type || '—',
    description,
    qty: Number(line.quantity ?? line.qty) || 1,
  };
}

function drawYesNo(doc: jsPDF, cell: { x: number; y: number; width: number; height: number }) {
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.5);
  doc.setTextColor(50, 50, 50);
  const box = 3.2;
  const gap = 1.3;
  const pairGap = 4.5;
  const widthOf = (label: string) => doc.getTextWidth(label) + gap + box;
  const total = widthOf('Sí') + pairGap + widthOf('No');
  let x = cell.x + Math.max(1, (cell.width - total) / 2);
  const midY = cell.y + cell.height / 2;

  const draw = (label: string) => {
    doc.text(label, x, midY + 1.1);
    const bx = x + doc.getTextWidth(label) + gap;
    doc.setDrawColor(90, 90, 90);
    doc.setLineWidth(0.3);
    doc.rect(bx, midY - box / 2, box, box);
    x = bx + box + pairGap;
  };
  draw('Sí');
  draw('No');
}

export function generateDeliveryFormPDF(
  lines: DeliveryFormLine[],
  options: DeliveryFormOptions
): jsPDF {
  const doc = new jsPDF({ orientation: 'l', unit: 'mm', format: 'a4' });
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const mx = 12;
  const mt = 14;
  let y = mt;

  if (options.logoPngBase64) {
    try {
      const slotW = 60;
      const slotH = 16;
      const pxToMm = 25.4 / 72;
      const wMm = (options.logoWidthPx ?? 100) * pxToMm;
      const hMm = (options.logoHeightPx ?? 100) * pxToMm;
      const scale = Math.min(slotW / wMm, slotH / hMm, 1);
      const fmt = options.logoPngBase64.startsWith('data:image/jpeg') ? 'JPEG' : 'PNG';
      doc.addImage(options.logoPngBase64, fmt, mx, y - 4, wMm * scale, hMm * scale);
    } catch { /* ignore */ }
  }

  doc.setFontSize(14);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(30, 30, 30);
  doc.text('Acta de Entrega e Instalación', pageW - mx, y, { align: 'right' });
  y += 6;
  doc.setFontSize(10);
  doc.setFont('helvetica', 'normal');
  doc.text(options.document_no, pageW - mx, y, { align: 'right' });
  if (options.reference) {
    y += 4.5;
    doc.setFontSize(8);
    doc.setTextColor(80, 80, 80);
    doc.text(options.reference, pageW - mx, y, { align: 'right' });
    doc.setTextColor(30, 30, 30);
  }
  y += 10;

  const infoY = y;
  const col1X = mx;
  const col2X = mx + 100;
  const col3X = mx + 200;
  const lineH = 4.5;

  doc.setFontSize(8.5);
  const drawField = (label: string, value: string, x: number, row: number) => {
    const fieldY = infoY + row * lineH;
    doc.setFont('helvetica', 'bold');
    doc.text(label, x, fieldY);
    doc.setFont('helvetica', 'normal');
    doc.text(value, x + doc.getTextWidth(label) + 1.5, fieldY);
  };

  const drawWrappedField = (label: string, value: string, x: number, startRow: number, maxW: number): number => {
    doc.setFont('helvetica', 'bold');
    doc.text(label, x, infoY + startRow * lineH);
    const labelW = doc.getTextWidth(label) + 1.5;
    doc.setFont('helvetica', 'normal');
    const words = String(value).split(/\s+/).filter(Boolean);
    let row = startRow;
    let line = '';
    let curX = x + labelW;
    let curMaxW = Math.max(20, maxW - labelW);
    for (const w of words) {
      const test = line ? `${line} ${w}` : w;
      if (line && doc.getTextWidth(test) > curMaxW) {
        doc.text(line, curX, infoY + row * lineH);
        row += 1;
        line = w;
        curX = x;
        curMaxW = maxW;
      } else {
        line = test;
      }
    }
    if (line) doc.text(line, curX, infoY + row * lineH);
    return row - startRow + 1;
  };

  const leftFields: Array<[string, string]> = [
    ['Cliente: ', options.customer_name ?? '—'],
    ['Contacto: ', options.contact_name ?? '—'],
  ];
  if (options.email) leftFields.push(['Email: ', options.email]);
  if (options.phone) leftFields.push(['Teléfono: ', options.phone]);
  leftFields.forEach(([label, value], row) => drawField(label, value, col1X, row));

  const rightFields: Array<[string, string]> = [
    ['Fecha: ', fmtDate(options.date) || '___/___/______'],
  ];
  if (options.valid_until) rightFields.push(['Válida hasta: ', fmtDate(options.valid_until) || options.valid_until]);
  if (options.salesperson) rightFields.push(['Vendedor: ', options.salesperson]);
  if (options.dealerName) rightFields.push(['Dealer: ', options.dealerName]);
  rightFields.forEach(([label, value], row) => drawField(label, value, col3X, row));

  let midRows = 0;
  if (options.address) {
    midRows += drawWrappedField('Dirección: ', options.address.replace(/\n/g, ', '), col2X, midRows, col3X - col2X - 4);
  }
  if (options.description?.trim()) {
    midRows += drawWrappedField('Descripción: ', options.description.trim(), col2X, midRows, col3X - col2X - 4);
  }

  const infoRows = Math.max(leftFields.length, rightFields.length, midRows, 1);
  y = infoY + infoRows * lineH + 3;

  doc.setFontSize(7.5);
  doc.setFont('helvetica', 'italic');
  doc.setTextColor(90, 90, 90);
  doc.text('Marque una casilla por ítem. Lo que no se entregue o no se instale queda anotado en Observaciones.', mx, y + 3);
  doc.setTextColor(30, 30, 30);
  y += 6;

  doc.setDrawColor(200);
  doc.setLineWidth(0.3);
  doc.line(mx, y, pageW - mx, y);
  y += 4;

  const tableBody = lines.map((line, idx) => [
    String(idx + 1),
    line.area ?? '—',
    line.position ?? '—',
    line.product_type ?? '—',
    line.description ?? '—',
    String(line.qty),
    '',
    '',
    '',
  ]);

  autoTable(doc, {
    startY: y,
    margin: { left: mx, right: mx, bottom: 14 },
    rowPageBreak: 'avoid',
    head: [[
      '#',
      'Área',
      'Posición',
      'Producto',
      'Descripción',
      'Cant.',
      'Entregado',
      'Instalado',
      'Observaciones',
    ]],
    body: tableBody,
    theme: 'grid',
    styles: {
      fontSize: 7.5,
      cellPadding: { top: 3.2, bottom: 3.2, left: 1.5, right: 1.5 },
      minCellHeight: 11,
      lineColor: [180, 180, 180],
      lineWidth: 0.25,
      textColor: [50, 50, 50],
      valign: 'middle',
    },
    headStyles: {
      fillColor: [240, 240, 240],
      textColor: [40, 40, 40],
      fontStyle: 'bold',
      fontSize: 7,
      halign: 'center',
    },
    columnStyles: {
      0: { halign: 'center', cellWidth: 8 },
      1: { cellWidth: 26 },
      2: { halign: 'center', cellWidth: 22 },
      3: { cellWidth: 26 },
      4: { cellWidth: 52 },
      5: { halign: 'center', cellWidth: 12 },
      6: { halign: 'center', cellWidth: 32 },
      7: { halign: 'center', cellWidth: 32 },
      8: { cellWidth: 'auto' },
    },
    didDrawCell: (data) => {
      if (data.section === 'body' && (data.column.index === 6 || data.column.index === 7)) {
        drawYesNo(doc, data.cell);
      }
    },
  });

  const finalY = (doc as jsPDF & { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY ?? y + 40;
  let footerY = finalY + 8;
  const footerBlockH = 62;
  if (footerY + footerBlockH > pageH - 10) {
    doc.addPage();
    footerY = mt;
  }

  doc.setFontSize(8);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(50, 50, 50);
  const statement = 'El cliente confirma que los ítems marcados fueron entregados y, cuando aplica, instalados. Pendientes, faltantes o daños anotados en Observaciones no se consideran aceptados.';
  const statementLines = doc.splitTextToSize(statement, pageW - mx * 2);
  doc.text(statementLines, mx, footerY);
  footerY += statementLines.length * 3.8 + 4;

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.5);
  doc.text('Pendientes / observaciones generales:', mx, footerY);
  footerY += 2;
  doc.setDrawColor(180);
  doc.setLineWidth(0.2);
  for (let i = 0; i < 3; i++) {
    footerY += 6;
    doc.line(mx, footerY, pageW - mx, footerY);
  }

  footerY += 12;
  const colW = (pageW - mx * 2) / 2;

  const drawSignature = (title: string, col: number) => {
    const x = mx + col * colW;
    const lineEnd = x + colW - 16;
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9);
    doc.setTextColor(30, 30, 30);
    doc.text(title, x, footerY);

    const row = (label: string, dy: number) => {
      const yy = footerY + dy;
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8);
      doc.text(label, x, yy);
      doc.setDrawColor(120);
      doc.setLineWidth(0.25);
      doc.line(x + 18, yy, lineEnd, yy);
    };
    row('Nombre:', 7);
    row('Firma:', 14);
    row('Fecha:', 21);
  };

  drawSignature('Firma del Cliente', 0);
  drawSignature('Firma de la empresa', 1);

  return doc;
}
