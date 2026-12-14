/**
 * QuoteNew - Create and Edit Quotes
 * Clean implementation from scratch
 */

import React, { useState, useEffect, useMemo, useRef } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { router } from '../../lib/router';
import { getReturnToFromCurrentQuery, navigateBackContextual, withReturnTo } from '../../lib/navigation/returnTo';
import { supabase } from '../../lib/supabase/client';
import { useUIStore } from '../../stores/ui-store';
import { useOrganizationContext } from '../../context/OrganizationContext';
import { useAccessContext } from '../../hooks/useAccessContext';
import { useDirectoryCustomers } from '../../hooks/useDirectoryCustomers';
import { useCreateQuote, useUpdateQuote, useQuoteLines, approveQuote, normalizeStatus } from '../../hooks/useQuotes';
import { useProductTypes } from '../../hooks/useProductTypes';
import { QuoteStatus } from '../../types/catalog';
import { Plus, Edit, Trash2, X, Download, GripVertical, Eye, Copy, FileText, Printer, ChevronDown, Settings2, ArrowLeft, Ruler, ShoppingBag, Ban, Check, ClipboardCheck } from 'lucide-react';
import { useProposalsByQuote, createProposalFromQuote } from '../../hooks/useProposals';
import { useActiveDealer } from '../../hooks/useActiveDealer';
import ProductConfigurator from './ProductConfigurator';
import { ProductConfig } from './product-config/types';
import { normalizeConfiguratorConfig, normalizeConfig } from './product-config/config-contract';
import Input from '../../components/ui/Input';
import Label from '../../components/ui/Label';
import { Select as SelectShadcn, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../components/ui/SelectShadcn';
import ConfirmDialog from '../../components/ui/ConfirmDialog';
import StatusBadge from '../../components/shared/StatusBadge';
import { generateQuotePDF, type PDFVariant } from '../../lib/pdf/generateQuotePDF';
import { generateMeasurementFormPDF, type MeasurementFormLine } from '../../lib/pdf/generateMeasurementFormPDF';
import { generateDeliveryFormPDF, toDeliveryFormLine } from '../../lib/pdf/generateDeliveryFormPDF';
import { getLogoPathFromUrl } from '../../lib/dealerLogo';
import { useCostSettings } from '../../hooks/useCosts';
import { useDealerTiers } from '../../hooks/useDealerTiers';
import { calculateQuoteLinePrice, getDealerTierDiscountPct } from '../../lib/pricing';
import { createQuoteLineFromConfiguredProduct } from '../../lib/quotes/createQuoteLineFromConfiguredProduct';
import { finalizeQuoteLineFromConfiguredProduct } from '../../lib/quotes/finalizeQuoteLineFromConfiguredProduct';
import { commitConfiguredProduct } from '../../lib/quotes/commitConfiguredProductToQuoteLine';
import { getConfigFromQuoteLine } from '../../lib/quotes/getConfigFromQuoteLine';
import { createConfiguredProductPreview, recalculateConfiguredProductTotals } from '../../lib/bom/createConfiguredProductPreview';
import { computeSelectedSnapshotTotals } from '../../lib/bom/snapshotSelectedTotals';
import DimensionsStackView from '../../components/DimensionsStackView';
import QuoteTermsDisplay from '../../components/sales/QuoteTermsDisplay';
import { resolveDefaultTermsTemplateId, fetchTermsTemplateById } from '../../lib/terms';
import { formatDraperyStyleLabel } from '../../lib/drapery/labels';

// ====================================================
// UTILS: Error Serialization (Safe)
// ====================================================
function safeErr(e: any) {
  return {
    message: e?.message,
    details: e?.details,
    hint: e?.hint,
    code: e?.code,
    status: e?.status,
  };
}

type CommercialAdjustmentMeta = {
  non_billable?: boolean;
  reason?: string | null;
  note?: string | null;
  extra_discount_pct?: number | null;
  extra_discount_amount?: number | null;
  effective_discount_pct?: number | null;
  base_unit_dealer_price?: number | null;
  base_line_total?: number | null;
  applied_unit_dealer_price?: number | null;
  applied_line_total?: number | null;
};

function getCommercialAdjustment(line: any): CommercialAdjustmentMeta | null {
  const raw = line?.metadata?.commercial_adjustment;
  if (!raw || typeof raw !== 'object') return null;
  return raw as CommercialAdjustmentMeta;
}

/** Short label for a line that already has a commercial discount, e.g. "−10%". */
function commercialDiscountLabel(line: any): string | null {
  const meta = getCommercialAdjustment(line);
  if (!meta) return null;
  if (meta.non_billable === true) return 'Non-billable';
  const pct = Number(meta.extra_discount_pct ?? meta.effective_discount_pct ?? 0);
  if (Number.isFinite(pct) && pct > 0) return `−${Number(pct.toFixed(2))}%`;
  const amount = Number(meta.extra_discount_amount ?? 0);
  if (Number.isFinite(amount) && amount > 0) return 'Discount';
  return null;
}

type GlobalDiscountSummary = {
  lineCount: number;
  adjustedCount: number;
  /** Set only when every line shares the same percentage discount. */
  uniformPct: number | null;
  reason: string;
  note: string;
  breakdown: { label: string; count: number }[];
  listTotal: number;
  currentTotal: number;
};

function summarizeGlobalDiscount(lines: any[]): GlobalDiscountSummary {
  const buckets = new Map<string, { label: string; count: number; pct: number | null; reason: string; note: string }>();
  let listTotal = 0;
  let currentTotal = 0;
  let adjustedCount = 0;

  for (const line of lines) {
    const meta = getCommercialAdjustment(line);
    const dealerTotal = Number(line?.dealer_price_total);
    const current = Number.isFinite(dealerTotal) ? dealerTotal : 0;
    const baseFromMeta = meta?.base_line_total != null ? Number(meta.base_line_total) : NaN;
    listTotal += Number.isFinite(baseFromMeta) ? baseFromMeta : current;
    currentTotal += current;

    const nonBillable = meta?.non_billable === true;
    const pctRaw = Number(meta?.extra_discount_pct ?? 0);
    const pct = Number.isFinite(pctRaw) && pctRaw > 0 ? Number(pctRaw.toFixed(2)) : 0;
    const amount = Number(meta?.extra_discount_amount ?? 0);
    const isAdjusted = nonBillable || pct > 0 || (Number.isFinite(amount) && amount > 0);
    if (!isAdjusted) continue;
    adjustedCount += 1;

    const key = nonBillable ? 'nb' : pct > 0 ? `pct:${pct}` : 'amount';
    const label = nonBillable ? 'Non-billable' : pct > 0 ? `${pct}%` : 'Fixed amount';
    const existing = buckets.get(key);
    if (existing) existing.count += 1;
    else buckets.set(key, { label, count: 1, pct: pct > 0 ? pct : null, reason: meta?.reason ?? '', note: meta?.note ?? '' });
  }

  const entries = [...buckets.values()];
  const only = entries.length === 1 ? entries[0] : null;
  const uniform = only && only.pct != null && only.count === lines.length ? only : null;

  return {
    lineCount: lines.length,
    adjustedCount,
    uniformPct: uniform?.pct ?? null,
    reason: uniform?.reason ?? '',
    note: uniform?.note ?? '',
    breakdown: entries.map((entry) => ({ label: entry.label, count: entry.count })),
    listTotal,
    currentTotal,
  };
}

function getCommercialBasePricing(
  line: any,
  dealerDiscountPctForDisplay: number
): { qty: number; baseUnit: number; baseLine: number; unitCost: number } {
  const qty = Math.max(1, Number(line?.quantity ?? line?.qty ?? 1) || 1);
  const unitMsrp =
    line?.unit_msrp != null && Number(line.unit_msrp) >= 0
      ? Number(line.unit_msrp)
      : (line?.msrp != null && qty > 0 ? Number(line.msrp) / qty : 0);
  const fallbackDealerUnit = unitMsrp * (1 - dealerDiscountPctForDisplay / 100);
  const commercialMeta = getCommercialAdjustment(line);
  const baseUnitCandidate = commercialMeta?.base_unit_dealer_price;
  const baseUnit = Number.isFinite(Number(baseUnitCandidate))
    ? Number(baseUnitCandidate)
    : Number.isFinite(Number(line?.unit_dealer_price_snapshot))
      ? Number(line.unit_dealer_price_snapshot)
      : fallbackDealerUnit;
  const unitCost = Number.isFinite(Number(line?.unit_cost_total_snapshot)) ? Number(line.unit_cost_total_snapshot) : 0;
  return { qty, baseUnit, baseLine: baseUnit * qty, unitCost };
}

function getEffectiveLinePrices(
  line: any,
  useDealerPrice: boolean,
  dealerDiscountPctForDisplay: number
): { qty: number; unitMsrp: number; unitPrice: number; lineTotal: number; isCommercialAdjusted: boolean } {
  const qty = Math.max(1, Number(line?.quantity ?? line?.qty ?? 1) || 1);
  const unitMsrp =
    line?.unit_msrp != null && Number(line.unit_msrp) >= 0
      ? Number(line.unit_msrp)
      : (line?.msrp != null && qty > 0
          ? Number(line.msrp) / qty
          : Number(line?.roll_msrp_snapshot || 0) + Number(line?.bom_msrp_snapshot || 0));

  if (!useDealerPrice) {
    return { qty, unitMsrp, unitPrice: unitMsrp, lineTotal: unitMsrp * qty, isCommercialAdjusted: false };
  }

  const fallbackUnitDealer = unitMsrp * (1 - dealerDiscountPctForDisplay / 100);
  const hasDealerUnitSnapshot = line?.unit_dealer_price_snapshot != null && !Number.isNaN(Number(line.unit_dealer_price_snapshot));
  const unitPrice = hasDealerUnitSnapshot ? Number(line.unit_dealer_price_snapshot) : fallbackUnitDealer;
  const hasDealerTotalSnapshot = line?.dealer_price_total != null && !Number.isNaN(Number(line.dealer_price_total));
  const lineTotal = hasDealerTotalSnapshot ? Number(line.dealer_price_total) : unitPrice * qty;
  const commercialMeta = getCommercialAdjustment(line);
  const isCommercialAdjusted = Boolean(
    commercialMeta &&
      (commercialMeta.non_billable === true ||
        (commercialMeta.extra_discount_pct != null && Number(commercialMeta.extra_discount_pct) > 0) ||
        (commercialMeta.extra_discount_amount != null && Number(commercialMeta.extra_discount_amount) > 0))
  );

  return { qty, unitMsrp, unitPrice, lineTotal, isCommercialAdjusted };
}

// ====================================================
// UTILS: Product Type Resolution (A)
// ====================================================
const PRODUCT_TYPE_ALIASES: Record<string, string[]> = {
  "roller-shade": ["roller_shade", "roller", "ROLLER", "roller-shade"],
  "dual-shade": ["dual_shade", "dual", "DUAL", "dual-shade"],
  "triple-shade": ["triple_shade", "triple", "TRIPLE", "triple-shade"],
  "drapery": ["drapery", "DRAPERY"],
  "awning": ["awning", "AWNING"],
};

function normalizePT(s: string) {
  return (s || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "_")
    .replace(/-/g, "_");
}

async function resolveProductTypeId(
  supabase: any,
  organizationId: string,
  productTypeRaw: string
): Promise<string | null> {
  // ✅ GUARDRAIL: No consultar sin organizationId
  if (!organizationId) {
    if (import.meta.env.DEV) {
      console.error("❌ resolveProductTypeId: Missing organizationId; cannot resolve ProductTypes.");
    }
    return null;
  }

  if (import.meta.env.DEV) {
    console.log("🔍 resolveProductTypeId DEBUG:", { organizationId, productTypeRaw });
  }

  const norm = normalizePT(productTypeRaw);
  const candidates = [
    ...(PRODUCT_TYPE_ALIASES[productTypeRaw] ?? []),
    norm,
    norm.replace(/_shade$/, ""),      // roller_shade -> roller
    norm.replace(/_shades$/, ""),
    productTypeRaw,
  ].filter(Boolean);

  // ✅ FIX: Soportar registros globales (organization_id NULL)
  // 1) exact/ilike on code
  for (const code of candidates) {
    // exact
    {
      // ✅ FIX: ProductTypes NO tiene columna "deleted"
      const { data, error } = await supabase
        .from("ProductTypes")
        .select("id")
        .or(`organization_id.eq.${organizationId},organization_id.is.null`)
        .eq("code", code)
        .limit(1);

      if (!error && data?.[0]?.id) {
        if (import.meta.env.DEV) {
          console.log("✅ resolveProductTypeId: Found by exact code", { code, id: data[0].id });
        }
        return data[0].id;
      }
    }
    // ilike
    {
      // ✅ FIX: ProductTypes NO tiene columna "deleted"
      const { data, error } = await supabase
        .from("ProductTypes")
        .select("id")
        .or(`organization_id.eq.${organizationId},organization_id.is.null`)
        .ilike("code", code)
        .limit(1);

      if (!error && data?.[0]?.id) {
        if (import.meta.env.DEV) {
          console.log("✅ resolveProductTypeId: Found by ilike code", { code, id: data[0].id });
        }
        return data[0].id;
      }
    }
  }

  // 2) fallback: by name
  for (const name of candidates) {
    // ✅ FIX: ProductTypes NO tiene columna "deleted"
    const { data, error } = await supabase
      .from("ProductTypes")
      .select("id")
      .or(`organization_id.eq.${organizationId},organization_id.is.null`)
      .ilike("name", `%${name.replace(/_/g, " ")}%`)
      .limit(1);
    if (!error && data?.[0]?.id) {
      if (import.meta.env.DEV) {
        console.log("✅ resolveProductTypeId: Found by name", { name, id: data[0].id });
      }
      return data[0].id;
    }
  }

  if (import.meta.env.DEV) {
    console.warn("⚠️ resolveProductTypeId: No match found", { productTypeRaw, candidates });
  }

  return null;
}

/** Build config_snapshot from productConfig for create_configured_product_and_bom_preview (EDIT SAVE). */
function buildConfigSnapshotFromProductConfig(productConfig: any): Record<string, any> {
  const configAny = productConfig;
  const finalNormalizedConfig = normalizeConfig(productConfig as any) as any;
  const panelsList = Array.isArray(configAny.panels) ? configAny.panels : (configAny.panels ? [configAny.panels] : []);
  const panelCount = configAny.measurements?.panel_count ?? (panelsList.length || 1);
  const widthTotalMm = configAny.measurements?.width_total_mm || panelsList.reduce((s: number, p: any) => s + (p?.width_mm || 0), 0) || (configAny.width_mm ?? 0);
  const measurements = configAny.measurements ?? {
    height_mm: finalNormalizedConfig.height_m ? finalNormalizedConfig.height_m * 1000 : configAny.height_mm ?? null,
    width_total_mm: widthTotalMm,
    panel_count: panelCount,
    panels: (panelsList.length ? panelsList : [{ index: 1, width_mm: configAny.width_mm || 0 }]).map((p: any, i: number) => ({ index: i + 1, width_mm: p?.width_mm ?? 0 })),
    is_interconnected: panelCount > 1,
  };
  const widthMmForBom = panelCount > 1 ? widthTotalMm : (panelsList[0]?.width_mm ?? configAny.width_mm ?? null);
  const pickSku = (cfg: any, keys: string[]): string | null => {
    for (const k of keys) {
      const v = cfg?.[k];
      if (typeof v === 'string' && v.trim().length > 0) return v.trim();
    }
    return null;
  };
  return {
    ...finalNormalizedConfig,
    width_mm: widthMmForBom ?? (finalNormalizedConfig.width_m ? finalNormalizedConfig.width_m * 1000 : null),
    height_mm: finalNormalizedConfig.height_m ? finalNormalizedConfig.height_m * 1000 : (measurements.height_mm ?? configAny.height_mm ?? null),
    measurements,
    hardware_color: (() => {
      const color = finalNormalizedConfig.hardware_color || configAny.hardwareColor || configAny.operatingSystemColor;
      if (!color) return null;
      return String(color).charAt(0).toUpperCase() + String(color).slice(1).toLowerCase();
    })(),
    bottom_bar_item_id: configAny.bottom_bar_item_id || null,
    bottom_bar_sku: pickSku(configAny, ['bottom_bar_sku', 'bottomBarSku', 'bottom_bar']) || null,
    headbox_item_id: (configAny.headbox_item_id === 'NONE' ? null : configAny.headbox_item_id) || null,
    headbox_sku: configAny.headbox_sku ? String(configAny.headbox_sku).trim() : null,
    side_channel_item_id: (configAny.side_channel_item_id === 'NONE' ? null : configAny.side_channel_item_id) || null,
    side_channel_sku: configAny.side_channel_sku ? String(configAny.side_channel_sku).trim() : null,
    bottom_channel_item_id: (configAny.bottom_channel_item_id === 'NONE' ? null : configAny.bottom_channel_item_id) || null,
    bottom_channel_sku: configAny.bottom_channel_sku ? String(configAny.bottom_channel_sku).trim() : null,
    motor_item_id: configAny.motor_item_id || null,
    motor_sku: configAny.motor_sku ? String(configAny.motor_sku).trim() : null,
    drive_item_id: configAny.drive_item_id || null,
    drive_sku: configAny.drive_sku ? String(configAny.drive_sku).trim() : null,
    tube_item_id: configAny.tube_item_id || null,
    tube_sku: pickSku(configAny, ['tube_sku', 'tubeSku', 'tube_type', 'tubeType']) || null,
    operating_type: configAny.operation_type || configAny.drive_type || null,
    track_only: configAny.track_only || false,
    roll_catalog_item_id: configAny.track_only ? null : (finalNormalizedConfig.fabric_variant_id || configAny.variantId || configAny.catalogItemId || null),
    quantity: finalNormalizedConfig.quantity || 1,
    fabricDrop: configAny.fabricDrop ?? configAny.fabric_drop ?? null,
    installationType: configAny.installationType ?? configAny.installation_type ?? null,
    installationLocation: configAny.installationLocation ?? configAny.installation_location ?? null,
    // Awning: frontal projection (mirrored into height_mm) and system (extensible/vertical)
    projection_mm: configAny.projection_mm ?? null,
    system: configAny.system ?? (productConfig.productType === 'awning' ? 'extensible' : productConfig.productType === 'awning-vertical' ? 'vertical' : null),
    drive_side: configAny.driveSide || configAny.drive_side || null,
    opening_direction: configAny.openingDirection || configAny.opening_direction || null,
    manufacturer: configAny.manufacturer || null,
    product_line: configAny.productLine || configAny.product_line || null,
    system_size: configAny.systemSize || configAny.system_size || null,
    style_code: configAny.styleCode || configAny.style_code || null,
    force_track_join: configAny.forceTrackJoin ?? configAny.force_track_join ?? false,
    bottom_hem_cm: configAny.bottom_hem_cm ?? null,
    bottom_hem_profile: configAny.bottom_hem_profile ?? null,
    cassette_type: configAny.cassette_type ?? configAny.cassetteType ?? null,
    frontFabric: configAny.frontFabric && typeof configAny.frontFabric === 'object' ? configAny.frontFabric : null,
    accessories: Array.isArray(configAny.accessories) ? configAny.accessories : (finalNormalizedConfig.accessories || []),
  };
}

// ====================================================
// UTILS: BOM Pricing Calculation (DEPRECATED - Legacy)
// ✅ Las tablas BOMInstances/BOMInstanceLines ya no existen.
// Los precios ahora vienen de ConfiguredProducts.bom_preview_snapshot
// ====================================================
async function priceFromBOMInstance(opts: {
  supabase: any;
  bomInstanceId: string;
  organizationId: string;
}) {
  const { supabase, bomInstanceId } = opts;

  // ✅ DEPRECATED: Esta función ya no se debe usar.
  // Los precios vienen de ConfiguredProducts.bom_preview_snapshot
  if (!bomInstanceId) {
    return { total: 0, totalCost: 0, missingParts: 0, linesCount: 0, pricedCount: 0 };
  }

  // 1) Trae líneas del BOM (puede fallar si tabla no existe)
  const { data: bomLines, error: linesErr } = await supabase
    .from("BOMInstanceLines")
    .select("id, resolved_part_id, qty, part_role")
    .eq("bom_instance_id", bomInstanceId)
    .eq("deleted", false);

  if (linesErr) {
    // ✅ Si la tabla no existe, retornar 0 silenciosamente
    if (linesErr.message?.includes('does not exist') || linesErr.code === '42P01') {
      console.warn('[priceFromBOMInstance] BOMInstanceLines table not found - using snapshot pricing');
      return { total: 0, totalCost: 0, missingParts: 0, linesCount: 0, pricedCount: 0 };
    }
    const errorDetails = safeErr(linesErr);
    throw new Error(errorDetails.message || 'Failed to fetch BOM lines');
  }

  const lines = bomLines ?? [];
  if (lines.length === 0) {
    return { total: 0, totalCost: 0, missingParts: 0, linesCount: 0, pricedCount: 0 };
  }

  const missing = lines.filter((l: any) => !l.resolved_part_id);
  const partIds = Array.from(
    new Set(lines.map((l: any) => l.resolved_part_id).filter(Boolean))
  ) as string[];

  // 2) MSRP map (CatalogItemsMSRP) - ✅ ESTA ES LA TABLA DE PRECIOS DE VENTA
  const msrpMap = new Map<string, number>();
  const costMap = new Map<string, number>();
  const msrpDetails: any[] = []; // Para debug
  
  if (partIds.length > 0) {
    // 2a) Fetch MSRP from CatalogItemsMSRP - ✅ TABLA PRINCIPAL DE PRECIOS
    const { data: msrpRows, error: msrpErr } = await supabase
      .from("CatalogItemsMSRP")
      .select("catalog_item_id, msrp, dealer_price")
      .in("catalog_item_id", partIds);

    if (msrpErr) {
      // ✅ FIX: Convertir error de Supabase a Error simple para evitar [circular]
      const errorDetails = safeErr(msrpErr);
      throw new Error(errorDetails.message || 'Failed to fetch MSRP data');
    }

    (msrpRows ?? []).forEach((r: any) => {
      msrpMap.set(r.catalog_item_id, Number(r.msrp ?? 0));
      msrpDetails.push({
        catalog_item_id: r.catalog_item_id,
        msrp: r.msrp,
        source: 'CatalogItemsMSRP',
      });
    });

    // 2b) Fetch cost_exw from CatalogItems (for all parts)
    // ✅ FIX: CatalogItems NO tiene columna "msrp" (está en CatalogItemsMSRP)
    // ✅ FIX: CatalogItems usa "is_active" (no "deleted")
    const { data: items, error: itemsErr } = await supabase
      .from("CatalogItems")
      .select("id, cost_exw, sku, name")
      .in("id", partIds)
      .eq("is_active", true);

    if (itemsErr) {
      // ✅ FIX: Convertir error de Supabase a Error simple para evitar [circular]
      const errorDetails = safeErr(itemsErr);
      throw new Error(errorDetails.message || 'Failed to fetch catalog items');
    }

    (items ?? []).forEach((it: any) => {
      // ✅ MSRP ya viene de CatalogItemsMSRP (paso 2a), no hay fallback desde CatalogItems
      // Cost: always from CatalogItems.cost_exw
      costMap.set(it.id, Number(it.cost_exw ?? 0));
    });

    // ✅ DEBUG: Mostrar qué items NO tienen MSRP
    const itemsWithoutMsrp = partIds.filter(id => !msrpMap.has(id) || msrpMap.get(id) === 0);
    if (itemsWithoutMsrp.length > 0 && import.meta.env.DEV) {
      console.warn('⚠️ Items sin MSRP en CatalogItemsMSRP:', itemsWithoutMsrp);
    }
  }

  // 3) Calculate totals
  let total = 0;
  let totalCost = 0;
  let pricedCount = 0;
  const pricingBreakdown: any[] = []; // Para debug

  for (const l of lines as any[]) {
    const partId = l.resolved_part_id;
    if (!partId) continue;

    const unitMsrp = Number(msrpMap.get(partId) ?? 0);
    const unitCost = Number(costMap.get(partId) ?? 0);
    const qty = Number(l.qty ?? 0);
    const lineTotal = unitMsrp * qty;

    if (unitMsrp > 0 && qty > 0) pricedCount += 1;
    total += lineTotal;
    totalCost += unitCost * qty;

    pricingBreakdown.push({
      partId,
      partRole: l.part_role,
      qty,
      unitMsrp,
      unitCost,
      lineTotal,
      msrpSource: msrpMap.has(partId) ? 'CatalogItemsMSRP.msrp' : 'MISSING',
    });
  }

  if (import.meta.env.DEV) {
    console.group('💰 DEBUG: BOM Pricing Breakdown');
    console.log('📊 BOM Instance ID:', bomInstanceId);
    console.log('📦 Total Lines:', lines.length);
    console.log('❌ Missing Parts (sin resolved_part_id):', missing.length);
    console.log('✅ Priced Items:', pricedCount);
    console.log('📋 Pricing Breakdown:', pricingBreakdown);
    console.log('💵 Total MSRP (CatalogItemsMSRP.msrp):', total);
    console.log('💵 Total Cost (CatalogItems.cost_exw):', totalCost);
    console.log('📊 MSRP Details:', msrpDetails);
    console.log('📊 MSRP Source Table: CatalogItemsMSRP');
    console.log('📊 MSRP Source Column: msrp');
    console.groupEnd();
  }

  return {
    total,
    totalCost,
    missingParts: missing.length,
    linesCount: lines.length,
    pricedCount,
  };
}

// Format currency
const formatCurrency = (amount: number, currency: string = 'USD') => {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amount);
};

// Currency options
const CURRENCY_OPTIONS = [
  { value: 'USD', label: 'USD - US Dollar' },
  { value: 'EUR', label: 'EUR - Euro' },
  { value: 'GBP', label: 'GBP - British Pound' },
  { value: 'MXN', label: 'MXN - Mexican Peso' },
  { value: 'CAD', label: 'CAD - Canadian Dollar' },
] as const;

// Schema for Quote - customer_id optional; description, notes, po_number for Dealer
const quoteSchema = z.object({
  quote_no: z.string().min(1, 'Quote number is required'),
  customer_id: z.string().uuid('Invalid customer ID').optional().or(z.literal('')),
  status: z.enum(['draft', 'approved', 'canceled']),
  currency: z.string().min(1, 'Currency is required'),
  description: z.string().optional(),
  project_address: z.string().optional(),
  notes: z.string().optional(),
  po_number: z.string().optional(),
  exempt_tax: z.boolean().optional(),
});

type QuoteFormValues = z.infer<typeof quoteSchema>;

interface Customer {
  id: string;
  organization_id: string;
  dealer_id?: string | null;
  customer_name: string;
  customer_type_name?: string | null; // VIP, Partner, Reseller, Distributor
  primary_contact_id?: string | null;
}

interface Contact {
  id: string;
  contact_name: string;
  email?: string | null;
  primary_phone?: string | null;
  customer_id?: string | null;
}

interface QuoteLineWithRelations {
  id: string;
  quote_id: string;
  catalog_item_id: string;
  qty: number;
  width_m?: number | null;
  height_m?: number | null;
  area?: string | null;
  position?: string | null;
  collection_name?: string | null;
  variant_name?: string | null;
  product_type?: string | null;
  product_type_id?: string | null;
  drive_type?: string | null;
  bottom_rail_type?: string | null;
  cassette?: boolean | null;
  cassette_type?: string | null;
  side_channel?: boolean | null;
  side_channel_type?: string | null;
  hardware_color?: string | null;
  computed_qty: number;
  line_total: number;
  ProductType?: { id: string; name: string } | null;
  CatalogItems?: { id: string; item_name: string; sku: string; uom: string } | null;
}

function QuoteActionsDropdown({ quoteId, quoteLineCount = 0, quoteStatus, onCreateOrder }: { quoteId: string; quoteLineCount?: number; quoteStatus: string; onCreateOrder: () => void }) {
  const { proposals, loading } = useProposalsByQuote(quoteId);
  const { activeDealerId } = useActiveDealer();
  const [creating, setCreating] = useState(false);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const hasQuoteLines = quoteLineCount > 0;

  useEffect(() => {
    const handleClick = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, []);

  const handleCreateProposal = async () => {
    if (!hasQuoteLines) {
      useUIStore.getState().addNotification({ type: 'error', title: 'Missing quote lines', message: 'Add at least one quote line before creating a proposal.' });
      return;
    }
    setCreating(true);
    setOpen(false);
    try {
      const result = await createProposalFromQuote(quoteId, { actingDealerId: activeDealerId ?? null });
      if ('error' in result) {
        useUIStore.getState().addNotification({ type: 'error', title: 'Error', message: result.error });
        return;
      }
      useUIStore.getState().addNotification({ type: 'success', title: 'Proposal created', message: 'Redirecting...' });
      router.navigate(`/sales/proposals/${result.proposalId}`);
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        disabled={creating || loading}
        className="flex items-center gap-1.5 px-3 py-1.5 rounded border border-gray-300 bg-white text-gray-700 transition-colors text-sm hover:bg-gray-50 disabled:opacity-50"
      >
        Actions
        <ChevronDown className="w-4 h-4 text-gray-500" />
      </button>
      {open && (
        <div className="absolute right-0 top-full mt-1 z-50 min-w-[180px] rounded-lg border border-gray-200 bg-white py-1 shadow-lg">
          <button
            type="button"
            className="w-full px-3 py-2 text-left text-sm text-gray-700 hover:bg-gray-50 flex items-center gap-2"
            onClick={handleCreateProposal}
            disabled={!hasQuoteLines}
          >
            <FileText className="w-4 h-4 shrink-0 text-gray-500" />
            Create Proposal
          </button>
          <button
            type="button"
            className={`w-full px-3 py-2 text-left text-sm flex items-center gap-2 ${quoteStatus === 'approved' ? 'text-gray-700 hover:bg-gray-50' : 'text-gray-400 cursor-not-allowed'}`}
            disabled={!hasQuoteLines || quoteStatus !== 'approved'}
            title={quoteStatus !== 'approved' ? 'Approve the quote first' : undefined}
            onClick={() => { setOpen(false); onCreateOrder(); }}
          >
            <ShoppingBag className="w-4 h-4 shrink-0" />
            Create Order
          </button>
        </div>
      )}
    </div>
  );
}

/** Proposals for this Quote — lista y crear, dentro de la página del Quote */
function QuoteProposalsSection({ quoteId, quoteLineCount = 0 }: { quoteId: string; quoteLineCount?: number }) {
  const { proposals, loading, refetch } = useProposalsByQuote(quoteId);
  const { activeDealerId } = useActiveDealer();
  const [creating, setCreating] = useState(false);
  const hasQuoteLines = quoteLineCount > 0;

  const handleCreate = async () => {
    if (!hasQuoteLines) {
      useUIStore.getState().addNotification({
        type: 'error',
        title: 'Missing quote lines',
        message: 'Add at least one quote line before creating a proposal.',
      });
      return;
    }
    setCreating(true);
    try {
      const result = await createProposalFromQuote(quoteId, { actingDealerId: activeDealerId ?? null });
      if ('error' in result) {
        useUIStore.getState().addNotification({ type: 'error', title: 'Error', message: result.error });
        return;
      }
      refetch();
      useUIStore.getState().addNotification({ type: 'success', title: 'Proposal created', message: 'Opening...' });
      router.navigate(`/sales/proposals/${result.proposalId}`);
    } finally {
      setCreating(false);
    }
  };

  const formatMoney = (amount: number | null | undefined, currency = 'USD') =>
    new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(amount ?? 0);

  const formatDate = (s: string | null | undefined) => {
    if (!s) return '—';
    try {
      const d = new Date(s);
      if (isNaN(d.getTime())) return '—';
      const dd = String(d.getDate()).padStart(2, '0');
      const mm = String(d.getMonth() + 1).padStart(2, '0');
      return `${dd}/${mm}/${d.getFullYear()}`;
    } catch {
      return '—';
    }
  };

  return (
    <div className="p-6">
      <div className="flex items-center justify-between mb-4">
        <div>
          <h2 className="text-lg font-semibold text-foreground">Proposals for this Quote</h2>
          <p className="text-sm text-gray-500 mt-1">
            {loading ? 'Loading...' : `${proposals.length} proposal${proposals.length !== 1 ? 's' : ''}`}
          </p>
        </div>
        <button
          type="button"
          onClick={handleCreate}
          disabled={creating || loading}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded border border-gray-300 bg-white text-gray-700 transition-colors text-sm hover:bg-gray-50 disabled:opacity-50"
          title={!hasQuoteLines ? 'Add at least one quote line first' : undefined}
        >
          <FileText className="w-4 h-4" />
          Create Proposal
        </button>
      </div>
      {loading ? (
        <div className="py-8 text-center text-gray-500 text-sm">Loading proposals...</div>
      ) : proposals.length === 0 ? (
        <div className="py-8 text-center text-gray-500 text-sm border border-dashed border-gray-200 rounded-lg">
          No proposals yet. Create one to send to the customer.
        </div>
      ) : (
        <div className="table-fit-wrapper border border-gray-200 rounded-lg">
          <table className="table-fit w-full text-sm">
            <thead className="bg-gray-50">
              <tr>
                <th className="py-2.5 px-4 text-left font-medium text-gray-700">Proposal No</th>
                <th className="py-2.5 px-4 text-left font-medium text-gray-700">Status</th>
                <th className="py-2.5 px-4 text-right font-medium text-gray-700">Total</th>
                <th className="py-2.5 px-4 text-left font-medium text-gray-700">Date</th>
                <th className="py-2.5 px-4 text-right font-medium text-gray-700 w-20">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-200">
              {proposals.map((p) => (
                <tr key={p.id} className="hover:bg-gray-50">
                  <td className="py-2.5 px-4 font-medium text-gray-900">{p.proposal_no ?? p.id.slice(0, 8)}</td>
                  <td className="py-2.5 px-4 text-gray-700 capitalize">{p.status}</td>
                  <td className="py-2.5 px-4 text-right text-gray-900">{formatMoney(p.total_amount)}</td>
                  <td className="py-2.5 px-4 text-gray-600">{formatDate(p.created_at)}</td>
                  <td className="py-2.5 px-4 text-right">
                    <button
                      type="button"
                      onClick={() => router.navigate(`/sales/proposals/${p.id}`)}
                      className="p-1.5 hover:bg-gray-100 rounded transition-colors text-gray-600"
                      title="View proposal"
                    >
                      <Eye className="w-4 h-4" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export default function QuoteNew() {
  const { activeOrganizationId } = useOrganizationContext();
  const { userType, isPortal, internalRole } = useAccessContext();
  const { activeDealerId: filterDealerId, setActiveDealerId, dealers } = useActiveDealer();
  const { createQuote, isCreating } = useCreateQuote();
  const { updateQuote, isUpdating } = useUpdateQuote();
  const [quoteId, setQuoteId] = useState<string | null>(null);
  // Synchronous mirror of quoteId so on-demand creation (e.g. quoting only a Custom Line)
  // never double-creates a quote when state hasn't flushed yet within the same handler.
  const liveQuoteIdRef = useRef<string | null>(null);
  const [quoteData, setQuoteData] = useState<any>(null);
  const { customers: directoryCustomers } = useDirectoryCustomers({ organizationId: activeOrganizationId });
  const [unassignedCustomers, setUnassignedCustomers] = useState<Customer[]>([]);
  const scopedCustomers: Customer[] = useMemo(
    () =>
      directoryCustomers.map((c) => ({
        id: c.id,
        organization_id: c.organization_id,
        dealer_id: c.dealer_id ?? null,
        customer_name: c.customer_name,
        customer_type_name: c.customer_type_name ?? null,
        primary_contact_id: c.primary_contact_id ?? null,
      })),
    [directoryCustomers]
  );
  const customers: Customer[] = useMemo(() => {
    if (userType !== 'internal' || !filterDealerId) return scopedCustomers;
    const merged = new Map<string, Customer>();
    for (const c of scopedCustomers) merged.set(c.id, c);
    for (const c of unassignedCustomers) merged.set(c.id, c);
    return Array.from(merged.values());
  }, [scopedCustomers, unassignedCustomers, userType, filterDealerId]);
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [selectedContactId, setSelectedContactId] = useState<string>('');
  const contactsForCustomerIdRef = useRef<string | null>(null);
  const [showConfigurator, setShowConfigurator] = useState(false);
  const [editingLineId, setEditingLineId] = useState<string | null>(null);
  const [draggedLineId, setDraggedLineId] = useState<string | null>(null);
  const [dragOverLineId, setDragOverLineId] = useState<string | null>(null);
  const [previewLineId, setPreviewLineId] = useState<string | null>(null);
  const [commercialLineId, setCommercialLineId] = useState<string | null>(null);
  const [commercialNonBillable, setCommercialNonBillable] = useState(false);
  const [commercialDiscountPct, setCommercialDiscountPct] = useState<string>('');
  const [commercialTargetUnitPrice, setCommercialTargetUnitPrice] = useState<string>('');
  const [commercialReason, setCommercialReason] = useState('');
  const [commercialNote, setCommercialNote] = useState('');
  const [savingCommercial, setSavingCommercial] = useState(false);
  const [globalCommercialOpen, setGlobalCommercialOpen] = useState(false);

  // ── Custom / service lines (inline-editable, saved on Quote save) ──
  // qty/unit_price are kept as raw strings while editing to avoid controlled
  // number-input quirks (stuck leading zero); parsed to numbers on save/total.
  type CustomLineCategory = 'service' | 'product' | 'shipping' | 'made_to_measure' | 'installation' | 'delivery' | 'other';
  // Dimensions are captured in millimeters (like the configurator) and stored as meters.
  type ServiceLineDraft = { id: string; name: string; qty: string; unit_cost: string; markup_pct: string; unit_price: string; category: CustomLineCategory; area: string; position: string; width_mm: string; height_mm: string; product_type_id: string; drive: string };
  const CUSTOM_LINE_CATEGORIES: { value: CustomLineCategory; label: string }[] = [
    { value: 'service', label: 'Service' },
    { value: 'product', label: 'Product' },
    { value: 'shipping', label: 'Shipping' },
    { value: 'made_to_measure', label: 'Made-to-measure' },
    { value: 'installation', label: 'Installation' },
    { value: 'delivery', label: 'Delivery' },
    { value: 'other', label: 'Other' },
  ];
  // Only made-to-measure custom lines carry width/height and require Confirm Measures.
  const MADE_TO_MEASURE_CATEGORY: CustomLineCategory = 'made_to_measure';
  const customCategoryLabel = (cat: string | null | undefined): string =>
    CUSTOM_LINE_CATEGORIES.find((c) => c.value === cat)?.label ?? 'Service';
  // Sale price from cost + markup. Returns '' so the field can stay empty while editing.
  const customLinePriceFromCostMarkup = (cost: string, markup: string): string => {
    const c = Number(cost);
    const m = Number(markup);
    if (!Number.isFinite(c) || c <= 0) return '';
    const pct = Number.isFinite(m) ? m : 0;
    return String(Math.round(c * (1 + pct / 100) * 100) / 100);
  };
  const [draftServiceLines, setDraftServiceLines] = useState<ServiceLineDraft[]>([]);
  const [savingServiceLines, setSavingServiceLines] = useState(false);
  // Custom Item is created/edited in a type-aware modal (one line at a time).
  const [editingCustomDraftId, setEditingCustomDraftId] = useState<string | null>(null);
  const [globalCommercialDiscountPct, setGlobalCommercialDiscountPct] = useState<string>('');
  const [globalCommercialReason, setGlobalCommercialReason] = useState('');
  const [globalCommercialNote, setGlobalCommercialNote] = useState('');
  const [savingGlobalCommercial, setSavingGlobalCommercial] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [approveConfirmOpen, setApproveConfirmOpen] = useState(false);
  const [deleteLineConfirmId, setDeleteLineConfirmId] = useState<string | null>(null);
  const [isDeletingLine, setIsDeletingLine] = useState(false);
  const [initialLineConfig, setInitialLineConfig] = useState<ProductConfig | undefined>(undefined);
  const [dealerInfo, setDealerInfo] = useState<{ id: string; name: string; number: string | null; dealer_tier_id: string | null } | null>(null);
  const configuratorDraftKey = quoteId ? `productConfiguratorDraft:${quoteId}` : null;

  const { lines: quoteLines, loading: loadingLines, error: errorLines, refetch: refetchLines } = useQuoteLines(quoteId);
  // Product types for made-to-measure custom items (excludes the internal "service" type).
  const { productTypes: allProductTypes } = useProductTypes();
  const selectableProductTypes = useMemo(
    () => (allProductTypes || []).filter((pt) => (pt.code ?? '').toLowerCase() !== 'service'),
    [allProductTypes],
  );
  const { settings: costSettings } = useCostSettings();
  const { tiers: dealerTiers } = useDealerTiers();
  const normalizedInternalRole = (internalRole ?? '').toString().trim().toLowerCase();
  // Org-only quote tools (Custom Line + Global Discount): same rule for both.
  // Dealers (userType === 'portal') must never see these.
  const canManageOrgQuoteTools =
    userType === 'internal' &&
    ['superadmin', 'admin', 'sales', 'sales_coordinator'].includes(normalizedInternalRole);
  const canManageGlobalDiscount = canManageOrgQuoteTools;
  // Any company user must pick a dealer. Never fall back to the oldest dealer
  // (Claroscuro), the customer's dealer, or a leftover session dealer.
  const requiresActingDealerSelection = userType === 'internal';

  // Form setup
  const {
    register,
    handleSubmit,
    formState: { errors },
    setValue,
    watch,
    getValues,
  } = useForm<QuoteFormValues>({
    resolver: zodResolver(quoteSchema),
    defaultValues: {
      status: 'draft',
      currency: 'USD',
      description: '',
      project_address: '',
      notes: '',
      po_number: '',
      exempt_tax: false,
    },
  });

  const selectedCustomerId = watch('customer_id');
  const selectedCustomer = customers.find((c) => c.id === selectedCustomerId);
  const selectedCustomerDealerId = selectedCustomer?.dealer_id ?? null;
  // New quotes by a company user belong only to the dealer they explicitly chose.
  const effectiveDealerIdForCreate = requiresActingDealerSelection
    ? (filterDealerId ?? null)
    : (dealerInfo?.id ?? selectedCustomerDealerId ?? quoteData?.dealer_id ?? filterDealerId ?? null);
  const missingRequiredDealerForCreate =
    !quoteId &&
    requiresActingDealerSelection &&
    !effectiveDealerIdForCreate;
  const effectiveCustomerIdForContacts = selectedCustomerId || (quoteId && quoteData?.customer_id) || null;
  const effectiveOrgIdForContacts = selectedCustomer?.organization_id ?? activeOrganizationId;

  // Prevent scroll bleed to the page behind the configurator modal.
  useEffect(() => {
    if (!showConfigurator) return;
    const scrollY = window.scrollY || window.pageYOffset || 0;
    const previousHtmlOverflow = document.documentElement.style.overflow;
    const previousOverflow = document.body.style.overflow;
    const previousOverscroll = document.body.style.overscrollBehavior;
    const previousPosition = document.body.style.position;
    const previousTop = document.body.style.top;
    const previousWidth = document.body.style.width;

    // Strong lock to prevent background scroll bleed on trackpads/macOS.
    document.documentElement.style.overflow = 'hidden';
    document.body.style.overflow = 'hidden';
    document.body.style.overscrollBehavior = 'none';
    document.body.style.position = 'fixed';
    document.body.style.top = `-${scrollY}px`;
    document.body.style.width = '100%';

    return () => {
      const y = Math.abs(parseInt(document.body.style.top || '0', 10)) || 0;
      document.documentElement.style.overflow = previousHtmlOverflow;
      document.body.style.overflow = previousOverflow;
      document.body.style.overscrollBehavior = previousOverscroll;
      document.body.style.position = previousPosition;
      document.body.style.top = previousTop;
      document.body.style.width = previousWidth;
      window.scrollTo(0, y);
    };
  }, [showConfigurator]);

  useEffect(() => {
    const loadUnassignedCustomersForDealerScope = async () => {
      if (!activeOrganizationId || userType !== 'internal' || !filterDealerId) {
        setUnassignedCustomers([]);
        return;
      }

      const { data, error } = await supabase
        .from('DirectoryCustomers')
        .select('id, organization_id, dealer_id, customer_name, customer_type_name, primary_contact_id')
        .eq('organization_id', activeOrganizationId)
        .eq('deleted', false)
        .is('dealer_id', null)
        .order('customer_name');

      if (error) {
        console.error('[QuoteNew] Error loading unassigned customers:', error);
        setUnassignedCustomers([]);
        return;
      }

      setUnassignedCustomers(
        (data ?? []).map((row: any) => ({
          id: row.id,
          organization_id: row.organization_id,
          dealer_id: row.dealer_id ?? null,
          customer_name: row.customer_name ?? '',
          customer_type_name: row.customer_type_name ?? null,
          primary_contact_id: row.primary_contact_id ?? null,
        }))
      );
    };

    loadUnassignedCustomersForDealerScope();
  }, [activeOrganizationId, userType, filterDealerId]);

  // Load contacts for selected customer only (single query by customer_id + organization_id; RLS applies)
  useEffect(() => {
    if (!effectiveCustomerIdForContacts || !effectiveOrgIdForContacts) {
      setContacts([]);
      contactsForCustomerIdRef.current = null;
      return;
    }
    let cancelled = false;
    (async () => {
      const { data, error } = await supabase
        .from('DirectoryContacts')
        .select('id, contact_name, contact_email, contact_primary_phone, customer_id')
        .eq('customer_id', effectiveCustomerIdForContacts)
        .eq('organization_id', effectiveOrgIdForContacts)
        .eq('deleted', false)
        .order('contact_name');
      if (cancelled) return;
      if (error) {
        console.error('[QuoteNew] Error loading contacts:', error);
        setContacts([]);
        contactsForCustomerIdRef.current = effectiveCustomerIdForContacts;
        return;
      }
      contactsForCustomerIdRef.current = effectiveCustomerIdForContacts;
      setContacts(
        (data ?? []).map((row: { id: string; contact_name: string; contact_email?: string | null; contact_primary_phone?: string | null; customer_id?: string | null }) => ({
          id: row.id,
          contact_name: row.contact_name ?? '',
          email: row.contact_email ?? null,
          primary_phone: row.contact_primary_phone ?? null,
          customer_id: row.customer_id ?? null,
        }))
      );
    })();
    return () => {
      cancelled = true;
    };
  }, [effectiveCustomerIdForContacts, effectiveOrgIdForContacts]);

  // Clear contact when customer changes and selected contact is not in the new list
  useEffect(() => {
    if (!selectedContactId || contactsForCustomerIdRef.current !== effectiveCustomerIdForContacts || contacts.length === 0) return;
    const found = contacts.some((c) => c.id === selectedContactId);
    if (!found) setSelectedContactId('');
  }, [contacts, selectedContactId, effectiveCustomerIdForContacts]);

  // Check URL for quote_id (edit mode) or line_id (edit line mode)
  useEffect(() => {
    const path = window.location.pathname;
    // Support both legacy and current routes:
    // - /sales/quotes/edit/:id   (legacy)
    // - /sales/quotes/:id/edit   (current)
    const legacyMatch = path.match(/\/sales\/quotes\/edit\/([^/]+)/);
    const currentMatch = path.match(/\/sales\/quotes\/([^/]+)\/edit/);
    const editQuoteId = legacyMatch?.[1] ?? currentMatch?.[1] ?? null;

    const urlParams = new URLSearchParams(window.location.search);
    const queryQuoteId = urlParams.get('quote_id');
    const lineId = urlParams.get('line_id');

    if (editQuoteId) {
      setQuoteId(editQuoteId);
    } else if (queryQuoteId) {
      setQuoteId(queryQuoteId);
      if (lineId) {
        setEditingLineId(lineId);
        // Don't show configurator immediately - wait for line config to load
        // It will be shown when initialLineConfig is set
      }
    }
  }, []);

  // Keep the synchronous quoteId mirror in sync with state.
  useEffect(() => {
    liveQuoteIdRef.current = quoteId;
  }, [quoteId]);

  // ✅ Persist configurator visibility across tab switches
  useEffect(() => {
    if (!quoteId || !configuratorDraftKey) return;
    if (editingLineId) return; // Do not override edit mode

    try {
      const rawDraft = window.sessionStorage.getItem(configuratorDraftKey);
      if (rawDraft && !showConfigurator) {
        setShowConfigurator(true);
      }
    } catch (err) {
      if (import.meta.env.DEV) {
        console.warn('[QuoteNew] Failed to restore configurator draft', err);
      }
    }
  }, [quoteId, configuratorDraftKey, editingLineId, showConfigurator]);

  // ✅ When tab becomes visible, reopen configurator if draft exists
  useEffect(() => {
    if (!quoteId || !configuratorDraftKey) return;
    if (editingLineId) return;

    const handleVisibility = () => {
      if (document.visibilityState !== 'visible') return;
      try {
        const rawDraft = window.sessionStorage.getItem(configuratorDraftKey);
        if (rawDraft && !showConfigurator) {
          setShowConfigurator(true);
        }
      } catch (err) {
        if (import.meta.env.DEV) {
          console.warn('[QuoteNew] Visibility restore failed', err);
        }
      }
    };

    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, [quoteId, configuratorDraftKey, editingLineId, showConfigurator]);

  const clearConfiguratorDraft = () => {
    if (!configuratorDraftKey) return;
    try {
      window.sessionStorage.removeItem(configuratorDraftKey);
    } catch (err) {
      if (import.meta.env.DEV) {
        console.warn('[QuoteNew] Failed to clear configurator draft', err);
      }
    }
  };

  // Load quote data when in edit mode
  useEffect(() => {
    const loadQuoteData = async () => {
      if (!quoteId || !activeOrganizationId) return;

      try {
        const { data, error } = await supabase
          .from('Quotes')
          .select('*')
          .eq('id', quoteId)
          .eq('organization_id', activeOrganizationId)
          .eq('deleted', false)
          .maybeSingle();

        if (error) throw error;

        if (data) {
          let hasSalesOrder = false;
          if (data.status === 'approved') {
            const { count } = await supabase
              .from('SalesOrders')
              .select('id', { count: 'exact', head: true })
              .eq('quote_id', quoteId)
              .or('deleted.is.false,deleted.is.null');
            hasSalesOrder = (count ?? 0) > 0;
          }
          setQuoteData({ ...data, _has_sales_order: hasSalesOrder });
          // Set all values, ensuring quote_no is set first and won't be overwritten
          const quoteNo = (data as any).quote_no || '';
          setValue('quote_no', quoteNo, { shouldValidate: true });
          setValue('customer_id', data.customer_id || '');
          const rawStatus = data.status as string;
          type FormStatus = 'draft' | 'approved' | 'canceled';
          const formStatus: FormStatus = rawStatus === 'rejected' || rawStatus === 'cancelled' || rawStatus === 'sent' ? 'canceled' : (['draft', 'approved', 'canceled'].includes(rawStatus) ? (rawStatus as FormStatus) : 'draft');
          setValue('status', (formStatus === 'canceled' ? 'draft' : formStatus) || 'draft');
          setValue('currency', 'USD'); // Default for UI formatting (not stored in DB)
          setValue('description', (data as any).description ?? '');
          setValue('project_address', (data as any).project_address ?? '');
          setValue('notes', (data as any).notes ?? '');
          setValue('po_number', (data as any).po_number ?? '');
          setValue('exempt_tax', (data as any).exempt_tax ?? false);
          // Load contact_id if it exists (contact_id DOES exist in Quotes table)
          if (data.contact_id) {
            setSelectedContactId(data.contact_id);
          }
          
          if (data.dealer_id) {
            const { data: dealer, error: dealerError } = await supabase
              .from('Dealers')
              .select('id, dealer_name, dealer_no, dealer_tier_id')
              .eq('id', data.dealer_id)
              .eq('organization_id', activeOrganizationId)
              .eq('deleted', false)
              .maybeSingle();

            if (!dealerError && dealer) {
              setDealerInfo({
                id: dealer.id,
                name: dealer.dealer_name || 'Unknown Dealer',
                number: dealer.dealer_no || null,
                dealer_tier_id: dealer.dealer_tier_id ?? null,
              });
            }
          }
        }
      } catch (err: unknown) {
        const msg =
          err instanceof Error ? err.message
            : typeof err === 'object' && err !== null && 'message' in err
              ? String((err as { message?: unknown }).message)
              : 'Unknown error';
        console.error('Error loading quote:', msg);
        useUIStore.getState().addNotification({
          type: 'error',
          title: 'Error',
          message: msg.includes('Failed to fetch')
            ? 'Failed to load quote data. Check your network connection and Supabase status.'
            : msg || 'Failed to load quote data',
        });
      }
    };

    loadQuoteData();
  }, [quoteId, activeOrganizationId, setValue]);

  // Load dealer info (for ALL users: portal and internal)
  // Reacts to filterDealerId changes (acting-as switcher)
  useEffect(() => {
    const loadDealerInfo = async () => {
      // Skip if editing and dealer already loaded from quote data
      if (quoteId && dealerInfo) return;
      
      if (!activeOrganizationId) {
        setDealerInfo(null);
        return;
      }

      try {
        if (isPortal) {
          // Portal user: use the ACTIVE dealer (workspace switcher / current_dealer_id).
          // Multi-dealer users switch dealers in-session, so the quote must follow the
          // active one — NOT the legacy DealerUsers row, which always points to the
          // original dealer. Legacy lookup remains only as fallback for accounts that
          // predate AppUsers memberships (no active dealer resolved).
          let targetDealerId: string | null = filterDealerId ?? null;

          if (!targetDealerId) {
            const { data: { user } } = await supabase.auth.getUser();
            if (!user) return;

            const { data: portalUser, error: portalError } = await supabase
              .from('DealerUsers')
              .select('dealer_id')
              .eq('user_id', user.id)
              .eq('deleted', false)
              .in('status', ['active', 'invited'])
              .limit(1)
              .maybeSingle();

            if (portalError) {
              console.error('Error loading portal user dealer:', portalError);
              return;
            }
            targetDealerId = portalUser?.dealer_id ?? null;
          }

          if (targetDealerId) {
            const { data: dealer, error: dealerError } = await supabase
              .from('Dealers')
              .select('id, dealer_name, dealer_no, dealer_tier_id')
              .eq('id', targetDealerId)
              .eq('organization_id', activeOrganizationId)
              .eq('deleted', false)
              .maybeSingle();

            if (dealerError) {
              console.error('Error loading dealer:', dealerError);
              return;
            }

            if (dealer) {
              setDealerInfo({
                id: dealer.id,
                name: dealer.dealer_name || 'Unknown Dealer',
                number: dealer.dealer_no || null,
                dealer_tier_id: dealer.dealer_tier_id ?? null,
              });
            }
          }
        } else {
          // Company user: only the dealer selected in Dealer filter. No automatic dealer.
          const targetDealerId = filterDealerId;
          if (!targetDealerId) {
            setDealerInfo(null);
            return;
          }
          const query = supabase
            .from('Dealers')
            .select('id, dealer_name, dealer_no, dealer_tier_id')
            .eq('organization_id', activeOrganizationId)
            .eq('deleted', false)
            .eq('status', 'active')
            .eq('id', targetDealerId);

          const { data: dealers, error: dealersError } = await query;

          if (dealersError) {
            console.error('Error loading dealers:', dealersError);
            return;
          }

          if (dealers && dealers.length > 0) {
            const dealer = dealers[0];
            setDealerInfo({
              id: dealer.id,
              name: dealer.dealer_name || 'Unknown Dealer',
              number: dealer.dealer_no || null,
              dealer_tier_id: dealer.dealer_tier_id ?? null,
            });
          } else {
            setDealerInfo(null);
          }
        }
      } catch (err) {
        console.error('Error loading dealer info:', err);
      }
    };

    loadDealerInfo();
  }, [isPortal, activeOrganizationId, filterDealerId, quoteId]);

  // Generate quote number for new quotes only (not when editing)
  useEffect(() => {
    const generateQuoteNo = async () => {
      // CRITICAL: Don't generate if editing - must preserve existing quote_no
      if (quoteId) {
        // When editing, ensure we keep the existing quote_no from quoteData
        // This will be set by loadQuoteData, but we ensure it's preserved here
        if (quoteData?.quote_no) {
          const currentQuoteNo = watch('quote_no');
          // Only set if it's different (to avoid unnecessary updates)
          if (currentQuoteNo !== quoteData.quote_no) {
            setValue('quote_no', quoteData.quote_no, { shouldValidate: true });
          }
        }
        return; // Never generate new number when editing
      }
      
      // Only generate for new quotes
      if (!activeOrganizationId) return;

      try {
        // Per-dealer sequence: QT-0100, QT-0101... (each dealer has independent QT sequence)
        const { generateNextQuoteNumber } = await import('../../lib/sequential-numbers');
        const dealerIdForSeq = dealerInfo?.id ?? selectedCustomerDealerId ?? filterDealerId ?? null;
        const quoteNo = await generateNextQuoteNumber(activeOrganizationId, dealerIdForSeq);
        setValue('quote_no', quoteNo, { shouldValidate: true });
      } catch (err) {
        console.error('Error generating quote number:', err);
        const fallbackNo = `QT-${Date.now().toString().slice(-6)}`;
        setValue('quote_no', fallbackNo, { shouldValidate: true });
      }
    };

    // Small delay to ensure quoteData is loaded when editing
    const timeoutId = setTimeout(() => {
      generateQuoteNo();
    }, 100);

    return () => clearTimeout(timeoutId);
  }, [activeOrganizationId, quoteId, setValue, watch, quoteData, dealerInfo?.id, selectedCustomerDealerId, filterDealerId]);

  // Dealer tier discount: aplicado a Quote Lines (mostrar dealer price); Proposals siguen con MSRP
  const dealerDiscountPctForDisplay = useMemo(
    () => getDealerTierDiscountPct(dealerInfo?.dealer_tier_id ?? null, dealerTiers),
    [dealerInfo?.dealer_tier_id, dealerTiers]
  );
  const dealerTierLabel = useMemo(
    () => dealerTiers.find((t) => t.id === dealerInfo?.dealer_tier_id)?.name ?? null,
    [dealerInfo?.dealer_tier_id, dealerTiers]
  );
  const useDealerPrice = !!dealerInfo;

  // Tax % from CostSettings (DB); default 7% if not set
  const taxPct = costSettings?.tax_pct ?? 0.07;
  const exemptTax = watch('exempt_tax') ?? false;

  // Calculate totals from quote lines: unit × qty (misma lógica que la tabla para que no varíe el unitario al cambiar qty)
  const totals = useMemo(() => {
    // Lines currently being edited inline (existing service lines) live in
    // draftServiceLines with their real id; skip them here to avoid double count.
    const editingIds = new Set(draftServiceLines.map((d) => d.id).filter((id) => !id.startsWith('temp-')));
    // Weighted-average effective dealer discount off MSRP: blends per-line tier
    // discounts AND any per-category caps (e.g. Motorized floored at 60%).
    // Only catalog/configured lines with a real MSRP base are counted.
    let msrpBase = 0;
    let dealerBase = 0;
    const subtotal = quoteLines.reduce((sum, line: any) => {
      if (editingIds.has(line.id)) return sum;
      const { qty, unitMsrp, lineTotal } = getEffectiveLinePrices(line, useDealerPrice, dealerDiscountPctForDisplay);
      if (useDealerPrice && unitMsrp > 0) {
        const { baseLine } = getCommercialBasePricing(line, dealerDiscountPctForDisplay);
        msrpBase += unitMsrp * qty;
        dealerBase += baseLine;
      }
      return sum + lineTotal;
    }, 0);
    const draftSubtotal = draftServiceLines.reduce((sum, d) => {
      const price = Number(d.unit_price) || 0;
      const qty = Math.max(1, Number(d.qty) || 1);
      return sum + price * qty;
    }, 0);
    const combined = subtotal + draftSubtotal;
    const taxAmount = exemptTax ? 0 : Math.round(combined * taxPct * 100) / 100;
    const total = exemptTax ? combined : combined + taxAmount;
    const effectiveDiscountPct =
      msrpBase > 0 ? Math.round((1 - dealerBase / msrpBase) * 1000) / 10 : null;
    const isBlendedDiscount =
      effectiveDiscountPct != null &&
      Math.abs(effectiveDiscountPct - dealerDiscountPctForDisplay) > 0.05;

    return { subtotal: combined, tax: taxAmount, total, effectiveDiscountPct, isBlendedDiscount };
  }, [quoteLines, draftServiceLines, useDealerPrice, dealerDiscountPctForDisplay, taxPct, exemptTax]);

  // Handle product configuration completion
  const handleProductConfigComplete = async (productConfig: ProductConfig) => {
    if (!quoteId || !activeOrganizationId) {
      useUIStore.getState().addNotification({
        type: 'error',
        title: 'Error',
        message: 'Quote must be saved first before adding lines',
      });
      return;
    }

    try {
      // Validate required fields for Roller Shade
      if (productConfig.productType === 'roller-shade') {
        // ✅ CRITICAL: Buscar width_m primero (unified contract), luego widthM (legacy), luego calcular desde width_mm
        const width_m = (productConfig as any).width_m || (productConfig as any).widthM || ((productConfig as any).width_mm ? (productConfig as any).width_mm / 1000 : null);
        const height_m = (productConfig as any).height_m || (productConfig as any).heightM || ((productConfig as any).height_mm ? (productConfig as any).height_mm / 1000 : null);
        const driveType = (productConfig as any).operation_type || (productConfig as any).drive_type;
        
        const errors: string[] = [];
        // ✅ DECISIÓN FINAL: tube_type NO es requerido (puede ser NULL, se resuelve del template)
        // ✅ roll NO es requerido (draft permitido sin roll)
        if (!width_m || width_m <= 0) errors.push('Width is required');
        if (!height_m || height_m <= 0) errors.push('Height is required');
        if (!driveType) errors.push('Drive Type is required (Manual or Motor)');
        
        if (errors.length > 0) {
          useUIStore.getState().addNotification({
            type: 'error',
            title: 'Validation Error',
            message: errors.join('. '),
          });
          return;
        }
      }
      
      const configuredProductId = (productConfig as any).configured_product_id;
      const configuredProductTotalsFromConfig = (productConfig as any).configured_product_totals;
      const draftQuoteLineId = (productConfig as any).quote_line_id;
      const isCatalogItem = productConfig.productType === 'catalog';
      const isWindowFilm = productConfig.productType === 'window-film';

      // EDIT: no ConfiguredProduct required (we create CP_NEW on save). Catalog/Film lines create their own CP via RPC.
      if (!editingLineId && !configuredProductId && !isCatalogItem && !isWindowFilm) {
        useUIStore.getState().addNotification({
          type: 'error',
          title: 'Configuration Error',
          message: 'ConfiguredProduct is required. Please complete the product configuration first.',
        });
        return;
      }

      if (!activeOrganizationId) {
        console.error("❌ Missing organizationId; cannot resolve ProductTypes.");
        useUIStore.getState().addNotification({
          type: "error",
          title: "Org not loaded",
          message: "No organizationId in session/profile. Fix auth profile.",
        });
        return;
      }

      let finalLineId: string | undefined = editingLineId ?? undefined;
      let rollItemId: string | null = null;
      let catalogItem: any = null;
      let collectionName: string | null = null;
      let variantName: string | null = null;
      let productTypeId: string | null = null;
      let width_m: number | null = null;
      let height_m: number | null = null;
      let quantity = 1;
      let normalized: ReturnType<typeof normalizeConfiguratorConfig> | undefined;
      let shouldUseSnapshotService = false;

      // ═══════════════════════════════════════════════════════════════════
      // CATALOG ITEM: create ConfiguredProduct via RPC then insert QuoteLine
      // ═══════════════════════════════════════════════════════════════════
      if (isCatalogItem && !editingLineId && quoteId) {
        const cfg = productConfig as any;
        const catalogItemId: string = cfg.catalog_item_id;
        const itemName: string = cfg.name ?? '';
        const itemSku: string = cfg.sku ?? '';
        const unitMsrp: number = Number(cfg.unit_price) || 0;
        const qty: number = Math.max(1, Number(cfg.qty) || 1);

        if (!catalogItemId) {
          useUIStore.getState().addNotification({
            type: 'error',
            title: 'Error',
            message: 'Please select a catalog item before saving.',
          });
          return;
        }

        // Fetch catalog product_type_id
        const { data: catalogPT } = await supabase
          .from('ProductTypes')
          .select('id')
          .eq('organization_id', activeOrganizationId)
          .eq('code', 'catalog')
          .maybeSingle();

        if (!catalogPT?.id) {
          useUIStore.getState().addNotification({
            type: 'error',
            title: 'Error',
            message: 'Catalog product type not found. Run DB migration.',
          });
          return;
        }

        // Fetch quote dealer_id
        const { data: quoteRow } = await supabase
          .from('Quotes')
          .select('dealer_id')
          .eq('id', quoteId)
          .eq('organization_id', activeOrganizationId)
          .maybeSingle();

        // Create ConfiguredProduct via RPC
        const { data: cpResult, error: cpError } = await supabase.rpc('create_catalog_configured_product', {
          p_org_id: activeOrganizationId,
          p_product_type_id: catalogPT.id,
          p_quote_id: quoteId,
          p_catalog_item_id: catalogItemId,
          p_qty: qty,
          p_unit_msrp: unitMsrp,
        });

        if (cpError || !cpResult?.configured_product_id) {
          console.error('[QuoteNew] create_catalog_configured_product failed', cpError);
          useUIStore.getState().addNotification({
            type: 'error',
            title: 'Error',
            message: cpError?.message || 'Failed to create configured product.',
          });
          return;
        }

        // Insert QuoteLine (minimal), then use RPC to set correct pricing from CatalogItemsMSRP
        const { data: insertedLine, error: insertError } = await supabase.from('QuoteLines').insert({
          organization_id: activeOrganizationId,
          quote_id: quoteId,
          dealer_id: quoteRow?.dealer_id ?? null,
          product_type: 'catalog',
          product_type_id: catalogPT.id,
          catalog_item_id: catalogItemId,
          configured_product_id: cpResult.configured_product_id,
          quantity: qty,
          name: itemName,
          sku: itemSku,
          position: cfg.position != null ? String(cfg.position) : null,
          area: cfg.area ?? null,
        }).select('id').single();

        if (insertError || !insertedLine?.id) {
          console.error('[QuoteNew] Catalog line insert failed', insertError);
          useUIStore.getState().addNotification({
            type: 'error',
            title: 'Error',
            message: insertError?.message || 'Failed to add catalog line.',
          });
          return;
        }

        // Set pricing from CatalogItemsMSRP via RPC (bypasses trigger guard)
        await supabase.rpc('update_catalog_quote_line_pricing', {
          p_quote_line_id: insertedLine.id,
          p_catalog_item_id: catalogItemId,
          p_name: itemName,
          p_sku: itemSku,
          p_qty: qty,
          p_area: cfg.area ?? null,
          p_position: cfg.position != null ? String(cfg.position) : null,
          p_configured_product_id: cpResult.configured_product_id,
        });

        useUIStore.getState().addNotification({
          type: 'success',
          title: 'Success',
          message: 'Catalog item added successfully.',
        });
        refetchLines();
        return;
      }

      // ═══════════════════════════════════════════════════════════════════
      // WINDOW FILM — NEW LINE (same as catalog but uses window_film ProductType)
      // ═══════════════════════════════════════════════════════════════════
      if (isWindowFilm && !editingLineId && quoteId) {
        const cfg = productConfig as any;
        const catalogItemId: string = cfg.catalog_item_id;
        const itemName: string = cfg.name ?? '';
        const itemSku: string = cfg.sku ?? '';
        const sellMode: string = cfg.sell_mode ?? 'roll';
        const rollWidthM: number = Number(cfg.roll_width_m) || 0;
        const rollLengthM: number = Number(cfg.roll_length_m) || 0;
        const rollAreaM2: number = Number(cfg.roll_area_m2) || 0;
        const linearLengthM: number = Number(cfg.linear_length_m) || 0;
        const areaM2: number = Number(cfg.area_m2) || 0;
        const qty: number = Math.max(1, Number(cfg.qty) || 1);
        const unitMsrp: number = Number(cfg.unit_price) || 0;

        if (!catalogItemId) {
          useUIStore.getState().addNotification({ type: 'error', title: 'Error', message: 'Please select a window film.' });
          return;
        }

        const { data: filmPT } = await supabase
          .from('ProductTypes')
          .select('id')
          .eq('organization_id', activeOrganizationId)
          .eq('code', 'window_film')
          .maybeSingle();

        if (!filmPT?.id) {
          useUIStore.getState().addNotification({ type: 'error', title: 'Error', message: 'Window Film product type not found.' });
          return;
        }

        const { data: quoteRow } = await supabase
          .from('Quotes')
          .select('dealer_id')
          .eq('id', quoteId)
          .eq('organization_id', activeOrganizationId)
          .maybeSingle();

        const effectiveQty = qty;
        const effectiveUnitMsrp = unitMsrp;

        const { data: cpResult, error: cpError } = await supabase.rpc('create_catalog_configured_product', {
          p_org_id: activeOrganizationId,
          p_product_type_id: filmPT.id,
          p_quote_id: quoteId,
          p_catalog_item_id: catalogItemId,
          p_qty: effectiveQty,
          p_unit_msrp: effectiveUnitMsrp,
        });

        if (cpError || !cpResult?.configured_product_id) {
          console.error('[QuoteNew] Window Film create_catalog_configured_product failed', cpError);
          useUIStore.getState().addNotification({ type: 'error', title: 'Error', message: cpError?.message || 'Failed to create film product.' });
          return;
        }

        const configSnapshot = {
          sell_mode: sellMode,
          pricing_uom: 'm',
          film_model: cfg.film_model ?? '',
          film_collection: cfg.film_collection ?? '',
          film_variant: cfg.film_variant ?? '',
          film_width: cfg.film_width ?? cfg.roll_width_inches ?? 0,
          manufacturer: cfg.manufacturer ?? '',
          roll_width_inches: cfg.roll_width_inches ?? cfg.film_width ?? 0,
          roll_width_m: rollWidthM,
          roll_length_m: rollLengthM,
          roll_area_m2: rollAreaM2,
          dealer_per_m: Number(cfg.dealer_per_linear_m) || 0,
          dealer_per_m2: Number(cfg.dealer_per_m2) || 0,
          dealer_per_linear_m: Number(cfg.dealer_per_linear_m) || 0,
          roll_dealer_total: Number(cfg.roll_dealer_total) || 0,
          linear_length_m: linearLengthM,
          area_m2: areaM2,
        };

        const displayName = sellMode === 'roll'
          ? `${itemName} × ${qty} roll${qty > 1 ? 's' : ''}`
          : `${itemName} — ${qty} × ${linearLengthM.toFixed(2)} m linear`;

        const unitAreaM2 = sellMode === 'roll' ? rollAreaM2 : areaM2;

        const { data: insertedLine, error: insertError } = await supabase.from('QuoteLines').insert({
          organization_id: activeOrganizationId,
          quote_id: quoteId,
          dealer_id: quoteRow?.dealer_id ?? null,
          product_type: 'window_film',
          product_type_id: filmPT.id,
          catalog_item_id: catalogItemId,
          configured_product_id: cpResult.configured_product_id,
          quantity: effectiveQty,
          name: displayName,
          sku: itemSku,
          position: cfg.position != null ? String(cfg.position) : null,
          area: cfg.area ?? null,
          config_snapshot: configSnapshot,
        }).select('id').single();

        if (insertError || !insertedLine?.id) {
          console.error('[QuoteNew] Window Film line insert failed', insertError);
          useUIStore.getState().addNotification({ type: 'error', title: 'Error', message: insertError?.message || 'Failed to add film line.' });
          return;
        }

        await supabase.rpc('update_window_film_quote_line_pricing', {
          p_quote_line_id: insertedLine.id,
          p_catalog_item_id: catalogItemId,
          p_name: displayName,
          p_sku: itemSku,
          p_qty: effectiveQty,
          p_area_m2: unitAreaM2,
          p_area: cfg.area ?? null,
          p_position: cfg.position != null ? String(cfg.position) : null,
          p_configured_product_id: cpResult.configured_product_id,
          p_config_snapshot: configSnapshot,
        });

        useUIStore.getState().addNotification({ type: 'success', title: 'Success', message: 'Window Film added successfully.' });
        refetchLines();
        return;
      }

      // ═══════════════════════════════════════════════════════════════════
      // EDIT SAVE — WINDOW FILM
      // ═══════════════════════════════════════════════════════════════════
      if (editingLineId && isWindowFilm) {
        const cfg = productConfig as any;
        const catalogItemId: string = cfg.catalog_item_id;
        const itemName: string = cfg.name ?? '';
        const itemSku: string = cfg.sku ?? '';
        const sellMode: string = cfg.sell_mode ?? 'roll';
        const rollWidthM: number = Number(cfg.roll_width_m) || 0;
        const rollLengthM: number = Number(cfg.roll_length_m) || 0;
        const rollAreaM2: number = Number(cfg.roll_area_m2) || 0;
        const linearLengthM: number = Number(cfg.linear_length_m) || 0;
        const areaM2: number = Number(cfg.area_m2) || 0;
        const qty: number = Math.max(1, Number(cfg.qty) || 1);
        const unitMsrp: number = Number(cfg.unit_price) || 0;

        if (!catalogItemId) {
          useUIStore.getState().addNotification({ type: 'error', title: 'Error', message: 'Please select a window film.' });
          return;
        }

        const { data: filmPT } = await supabase
          .from('ProductTypes')
          .select('id')
          .eq('organization_id', activeOrganizationId)
          .eq('code', 'window_film')
          .maybeSingle();

        if (!filmPT?.id) {
          useUIStore.getState().addNotification({ type: 'error', title: 'Error', message: 'Window Film product type not found.' });
          return;
        }

        const effectiveQty = qty;
        const effectiveUnitMsrp = unitMsrp;

        const { data: cpResult, error: cpError } = await supabase.rpc('create_catalog_configured_product', {
          p_org_id: activeOrganizationId,
          p_product_type_id: filmPT.id,
          p_quote_id: quoteId,
          p_catalog_item_id: catalogItemId,
          p_qty: effectiveQty,
          p_unit_msrp: effectiveUnitMsrp,
        });

        if (cpError || !cpResult?.configured_product_id) {
          useUIStore.getState().addNotification({ type: 'error', title: 'Error', message: cpError?.message || 'Failed to update film product.' });
          return;
        }

        const configSnapshot = {
          sell_mode: sellMode,
          pricing_uom: 'm',
          film_model: cfg.film_model ?? '',
          film_collection: cfg.film_collection ?? '',
          film_variant: cfg.film_variant ?? '',
          film_width: cfg.film_width ?? cfg.roll_width_inches ?? 0,
          manufacturer: cfg.manufacturer ?? '',
          roll_width_inches: cfg.roll_width_inches ?? cfg.film_width ?? 0,
          roll_width_m: rollWidthM,
          roll_length_m: rollLengthM,
          roll_area_m2: rollAreaM2,
          dealer_per_m: Number(cfg.dealer_per_linear_m) || 0,
          dealer_per_m2: Number(cfg.dealer_per_m2) || 0,
          dealer_per_linear_m: Number(cfg.dealer_per_linear_m) || 0,
          roll_dealer_total: Number(cfg.roll_dealer_total) || 0,
          linear_length_m: linearLengthM,
          area_m2: areaM2,
        };

        const displayName = sellMode === 'roll'
          ? `${itemName} × ${qty} roll${qty > 1 ? 's' : ''}`
          : `${itemName} — ${qty} × ${linearLengthM.toFixed(2)} m linear`;

        const unitAreaM2 = sellMode === 'roll' ? rollAreaM2 : areaM2;

        await supabase.rpc('update_window_film_quote_line_pricing', {
          p_quote_line_id: editingLineId,
          p_catalog_item_id: catalogItemId,
          p_name: displayName,
          p_sku: itemSku,
          p_qty: effectiveQty,
          p_area_m2: unitAreaM2,
          p_area: cfg.area ?? null,
          p_position: cfg.position != null ? String(cfg.position) : null,
          p_configured_product_id: cpResult.configured_product_id,
          p_config_snapshot: configSnapshot,
        });

        useUIStore.getState().addNotification({ type: 'success', title: 'Success', message: 'Window Film updated successfully.' });
        await refetchLines();
        setShowConfigurator(false);
        setEditingLineId(null);
        setInitialLineConfig(undefined);
        clearConfiguratorDraft();
        return;
      }

      // ═══════════════════════════════════════════════════════════════════
      // EDIT SAVE — CATALOG ITEM (simple: update qty/area/position + re-create CP)
      // ═══════════════════════════════════════════════════════════════════
      if (editingLineId && isCatalogItem) {
        const cfg = productConfig as any;
        const catalogItemId: string = cfg.catalog_item_id;
        const itemName: string = cfg.name ?? '';
        const itemSku: string = cfg.sku ?? '';
        const unitMsrp: number = Number(cfg.unit_price) || 0;
        const qty: number = Math.max(1, Number(cfg.qty) || 1);
        const totalMsrp = unitMsrp * qty;

        if (!catalogItemId) {
          useUIStore.getState().addNotification({ type: 'error', title: 'Error', message: 'Please select a catalog item.' });
          return;
        }

        const { data: catalogPT } = await supabase
          .from('ProductTypes')
          .select('id')
          .eq('organization_id', activeOrganizationId)
          .eq('code', 'catalog')
          .maybeSingle();

        if (!catalogPT?.id) {
          useUIStore.getState().addNotification({ type: 'error', title: 'Error', message: 'Catalog product type not found.' });
          return;
        }

        const { data: cpResult, error: cpError } = await supabase.rpc('create_catalog_configured_product', {
          p_org_id: activeOrganizationId,
          p_product_type_id: catalogPT.id,
          p_quote_id: quoteId,
          p_catalog_item_id: catalogItemId,
          p_qty: qty,
          p_unit_msrp: unitMsrp,
        });

        if (cpError || !cpResult?.configured_product_id) {
          console.error('[QuoteNew EDIT CATALOG] create_catalog_configured_product failed', cpError);
          useUIStore.getState().addNotification({ type: 'error', title: 'Error', message: cpError?.message || 'Failed to update catalog item.' });
          return;
        }

        const { error: updateErr } = await supabase.rpc('update_catalog_quote_line_pricing', {
          p_quote_line_id: editingLineId,
          p_catalog_item_id: catalogItemId,
          p_name: itemName,
          p_sku: itemSku,
          p_qty: qty,
          p_area: cfg.area ?? null,
          p_position: cfg.position != null ? String(cfg.position) : null,
          p_configured_product_id: cpResult.configured_product_id,
        });

        if (updateErr) {
          console.error('[QuoteNew EDIT CATALOG] update_catalog_quote_line_pricing failed', updateErr);
          useUIStore.getState().addNotification({ type: 'error', title: 'Error', message: updateErr.message || 'Failed to update pricing.' });
          return;
        }

        useUIStore.getState().addNotification({ type: 'success', title: 'Success', message: 'Catalog item updated successfully.' });
        await refetchLines();
        setShowConfigurator(false);
        setEditingLineId(null);
        setInitialLineConfig(undefined);
        clearConfiguratorDraft();
        return;
      }

      // ═══════════════════════════════════════════════════════════════════
      // EDIT SAVE: same QuoteLine + new ConfiguredProduct (CP_NEW). Branch runs first and returns at end.
      // ═══════════════════════════════════════════════════════════════════
      if (editingLineId) {
        // ═══════════════════════════════════════════════════════
        // EDIT SAVE — Backend is source of truth for EVERYTHING.
        // 1. Build snapshot → 2. Backend creates CP_NEW → 3. Read CP_NEW → 4. Copy to QuoteLine → 5. Backend prices it
        // ═══════════════════════════════════════════════════════

        // 1. Resolve product type
        const productTypeId = productConfig.productTypeId
          || (productConfig.productType ? await resolveProductTypeId(supabase, activeOrganizationId, productConfig.productType) : null);
        if (!productTypeId) {
          useUIStore.getState().addNotification({ type: 'error', title: 'Error', message: 'Product Type not found.' });
          return;
        }

        // 2. Use the CP already created by ProductConfigurator if available; otherwise create one
        let cpNewId: string;
        const existingCpId = (productConfig as any).configured_product_id;
        if (existingCpId) {
          cpNewId = existingCpId;
        } else {
          const configSnapshot = buildConfigSnapshotFromProductConfig(productConfig);
          const previewResult = await createConfiguredProductPreview({
            organization_id: activeOrganizationId,
            product_type_id: productTypeId,
            config_snapshot: configSnapshot,
            quote_id: quoteId || null,
          });
          cpNewId = previewResult.configured_product_id;
        }

        // 3. Read CP_NEW from backend — this is the ONLY source of truth
        const { data: cpNew } = await supabase
          .from('ConfiguredProducts')
          .select('width_mm, height_mm, roll_catalog_item_id, roll_sku, roll_collection_name, roll_variant_name, config_snapshot')
          .eq('id', cpNewId)
          .eq('organization_id', activeOrganizationId)
          .maybeSingle();

        const width_m = cpNew?.width_mm ? Number(cpNew.width_mm) / 1000 : null;
        const height_m = cpNew?.height_mm ? Number(cpNew.height_mm) / 1000 : null;

        if (!width_m || !height_m) {
          console.error('[QuoteNew EDIT] CP_NEW has no dimensions', { cpNewId, cpNew });
          useUIStore.getState().addNotification({
            type: 'error',
            title: 'Invalid Dimensions',
            message: 'Backend returned invalid dimensions. Please check measurements.',
          });
          return;
        }

        // Fetch CatalogItem name/sku so QuoteLine.name and .sku stay in sync
        let rollItemName: string | null = null;
        let rollItemSku: string | null = null;
        if (cpNew?.roll_catalog_item_id) {
          const { data: rollCi } = await supabase
            .from('CatalogItems')
            .select('name, sku')
            .eq('id', cpNew.roll_catalog_item_id)
            .eq('is_active', true)
            .maybeSingle();
          rollItemName = rollCi?.name ?? null;
          rollItemSku = rollCi?.sku ?? cpNew.roll_sku ?? null;
        }

        // 4. Update QuoteLine — only structural fields, NO pricing
        const driveTypeRaw = (productConfig as any).operation_type || (productConfig as any).drive_type || null;
        const normalizedDriveType =
          driveTypeRaw === 'motorized'
            ? 'motor'
            : driveTypeRaw === 'manual'
              ? 'manual'
              : driveTypeRaw;
        const refreshedConfigSnapshot = buildConfigSnapshotFromProductConfig(productConfig);

        const updatePayload: Record<string, any> = {
          configured_product_id: cpNewId,
          product_type_id: productTypeId,
          product_type: productConfig.productType ?? null,
          width_m,
          height_m,
          area: productConfig.area ?? null,
          position: productConfig.position != null ? String(productConfig.position) : null,
          quantity: productConfig.quantity ?? 1,
          fabric_drop: (productConfig as any).fabricDrop ?? (productConfig as any).drop_type ?? null,
          installation_type: (productConfig as any).installationType ?? null,
          installation_location: (productConfig as any).installationLocation ?? null,
          // Persist the backend-canonical snapshot generated for the new ConfiguredProduct.
          // This avoids stale/mixed measurements in QuoteLine list rendering.
          config_snapshot: cpNew?.config_snapshot ?? refreshedConfigSnapshot,
          drive_type: normalizedDriveType ?? null,
          // NOTE: drive_system_label is NOT a QuoteLines column — it is a derived
          // label recomputed in useQuotes from drive_type + manufacturer. Do not
          // write it here (PostgREST PGRST204: column not in schema cache).
        };
        // Sync fabric/roll fields — always set (clear stale values from previous product type)
        updatePayload.catalog_item_id = cpNew?.roll_catalog_item_id ?? null;
        updatePayload.name = rollItemName ?? null;
        updatePayload.sku = rollItemSku ?? null;
        updatePayload.collection_name = cpNew?.roll_collection_name ?? null;
        updatePayload.variant_name = cpNew?.roll_variant_name ?? null;

        const { error: updateError } = await supabase
          .from('QuoteLines')
          .update(updatePayload)
          .eq('id', editingLineId)
          .eq('organization_id', activeOrganizationId);
        if (updateError) throw updateError;

        // GARANTÍA: asegurar que la línea apunte SIEMPRE al CP recién creado (evita CP viejo al reabrir Edit).
        const { error: linkError } = await supabase
          .from('QuoteLines')
          .update({ configured_product_id: cpNewId })
          .eq('id', editingLineId)
          .eq('organization_id', activeOrganizationId);
        if (linkError) {
          if (import.meta.env.DEV) console.error('[QuoteNew EDIT] configured_product_id update failed', linkError);
          throw linkError;
        }

        rollItemId = cpNew?.roll_catalog_item_id ?? null;
        finalLineId = editingLineId;

        // 5. Sync accessories
        const accessoriesForEdit = (productConfig as any).accessories || [];
        try {
          await supabase.from('QuoteLineComponents').update({ deleted: true }).eq('quote_line_id', editingLineId).eq('organization_id', activeOrganizationId).or('source.eq.accessory,component_role.eq.accessory');
          if (accessoriesForEdit.length > 0) {
            const accessoryIds = accessoriesForEdit.map((a: any) => a.id).filter(Boolean);
            if (accessoryIds.length > 0) {
              const { data: accessoryItems } = await supabase.from('CatalogItems').select('id, item_name, sku, cost_exw, default_margin_pct').in('id', accessoryIds).eq('organization_id', activeOrganizationId).eq('is_active', true);
              const rows = accessoriesForEdit.map((acc: any) => {
                const ci = accessoryItems?.find((item: any) => item.id === acc.id);
                const unitCost = acc.price || ci?.cost_exw || 0;
                return { organization_id: activeOrganizationId, quote_line_id: editingLineId, catalog_item_id: acc.id, qty: acc.qty || 1, unit_cost_exw: unitCost, source: 'accessory', component_role: 'accessory', uom: (ci as any)?.uom || 'ea' };
              });
              if (rows.length > 0) await supabase.from('QuoteLineComponents').insert(rows);
            }
          }
        } catch (e) { if (import.meta.env.DEV) console.warn('Accessories sync error:', e); }

        // 6. Sync pricing from CP — always use the RPC so dealer_price_total,
        //    total_cost, and all snapshots stay in sync with the current quantity.
        try {
          const newQty = Math.max(1, productConfig.quantity ?? 1);
          await supabase.from('QuoteLines').update({ pricing_locked: false }).eq('id', editingLineId).eq('organization_id', activeOrganizationId);
          const { error: syncErr } = await supabase.rpc('sync_quote_line_pricing_from_configured_product', {
            p_quote_line_id: editingLineId,
          });
          if (syncErr) {
            console.error('[QuoteNew EDIT] sync_quote_line_pricing_from_configured_product failed', syncErr);
            throw syncErr;
          }
          const { data: afterSync } = await supabase.from('QuoteLines').select('msrp').eq('id', editingLineId).eq('organization_id', activeOrganizationId).maybeSingle();
          const totalAfter = afterSync?.msrp != null ? Number(afterSync.msrp) : null;
          if (totalAfter != null && totalAfter > 0 && newQty > 0) {
            await supabase.from('QuoteLines').update({ unit_msrp: totalAfter / newQty }).eq('id', editingLineId).eq('organization_id', activeOrganizationId);
          }
        } catch (e) {
          if (import.meta.env.DEV) console.warn('Sync pricing RPC error (non-fatal):', e);
        }

        // 7. Optional: cost engine for QuoteLineCosts / reporting (do not rely on it for msrp)
        try { await supabase.rpc('compute_quote_line_cost', { p_quote_line_id: editingLineId }); } catch (_) {}

        // 8. Done — refetch and close
        useUIStore.getState().addNotification({ type: 'success', title: 'Success', message: 'Quote line updated successfully' });
        await refetchLines();

        if (import.meta.env.DEV) {
          const { data: lineAfter } = await supabase.from('QuoteLines').select('id, configured_product_id, msrp, unit_msrp').eq('id', editingLineId).maybeSingle();
          const cpMatch = lineAfter?.configured_product_id === cpNewId;
          if (!cpMatch) {
            console.error('[QuoteNew EDIT] QuoteLine.configured_product_id mismatch after save. Run: select id, configured_product_id from "QuoteLines" where id = \'' + editingLineId + '\'; expected cp.id = ' + cpNewId);
          } else {
            console.debug('[QuoteNew EDIT] configured_product_id verified', { quote_line_id: editingLineId, configured_product_id: lineAfter?.configured_product_id });
          }
          const { data: cpSnap } = await supabase.from('ConfiguredProducts').select('bom_preview_snapshot').eq('id', cpNewId).maybeSingle();
          const totals = (cpSnap as any)?.bom_preview_snapshot?.totals;
          const snapshotTotalMsrp = totals?.total_msrp ?? totals?.roll_msrp_total + totals?.bom_total;
          console.debug('[QuoteNew EDIT] Pricing check', {
            quote_line_msrp: lineAfter?.msrp,
            quote_line_unit_msrp: lineAfter?.unit_msrp,
            cp_snapshot_total_msrp: snapshotTotalMsrp,
            match: lineAfter?.msrp != null && snapshotTotalMsrp != null,
          });
        }

        setShowConfigurator(false);
        setEditingLineId(null);
        return;
      } else {
      // ✅ OBTENER ConfiguredProduct desde DB - REQUERIDO (ADD path)
      const { data: configuredProductData, error: cpError } = await supabase
        .from('ConfiguredProducts')
        .select('roll_catalog_item_id, roll_sku, roll_collection_name, roll_variant_name, roll_msrp_total, roll_width, width_mm, height_mm, quantity')
        .eq('id', configuredProductId)
        .eq('organization_id', activeOrganizationId)
        .eq('deleted', false)
        .maybeSingle();

      if (cpError) {
        console.error('[QuoteNew] Error loading ConfiguredProduct:', cpError);
        useUIStore.getState().addNotification({
          type: 'error',
          title: 'Configuration Error',
          message: `Failed to load ConfiguredProduct: ${cpError.message}`,
        });
        return;
      }

      if (!configuredProductData) {
        useUIStore.getState().addNotification({
          type: 'error',
          title: 'Configuration Not Found',
          message: `ConfiguredProduct ${configuredProductId} not found. Please reconfigure the product.`,
        });
        return;
      }

      const area = productConfig.area || null;
      const position = productConfig.position || null;
      width_m = (configuredProductData.width_mm ? configuredProductData.width_mm / 1000 : null) || (productConfig as any).width_m || null;
      height_m = (configuredProductData.height_mm ? configuredProductData.height_mm / 1000 : null) || (productConfig as any).height_m || null;
      quantity = configuredProductData.quantity || productConfig.quantity || 1;

      rollItemId = configuredProductData.roll_catalog_item_id || null;
      
      if (import.meta.env.DEV) {
        console.log('[QuoteNew] Loaded ConfiguredProduct data:', {
          configured_product_id: configuredProductId,
          roll_catalog_item_id: rollItemId,
          roll_collection_name: configuredProductData.roll_collection_name,
          roll_variant_name: configuredProductData.roll_variant_name,
        });
      }

      // Obtener CatalogItem y MSRP si hay roll
      catalogItem = null;
      let msrpSaleOut: number | null = null;
      
      if (rollItemId) {
        // Obtener CatalogItem
        const { data: rollData } = await supabase
          .from('CatalogItems')
          .select('name, collection_name, variant_name, cost_exw, default_margin_pct, uom, item_category_id, sku')
          .eq('id', rollItemId)
          .eq('is_roll', true)
          .or(`organization_id.eq.${activeOrganizationId},organization_id.is.null`)
          .eq('is_active', true)
          .maybeSingle();
        
        catalogItem = rollData || {
          name: null,
          collection_name: configuredProductData.roll_collection_name,
          variant_name: configuredProductData.roll_variant_name,
          sku: configuredProductData.roll_sku,
        };

        // Obtener MSRP desde CatalogItemsMSRP
        const { data: msrpCache } = await supabase
          .from('CatalogItemsMSRP')
          .select('msrp')
          .eq('catalog_item_id', rollItemId)
          .or(`organization_id.eq.${activeOrganizationId},organization_id.is.null`)
          .maybeSingle();

        msrpSaleOut = msrpCache?.msrp || null;
      }

      // Get product type ID - CRITICAL: Always try to find product_type_id
      productTypeId = productConfig.productType
        ? await resolveProductTypeId(supabase, activeOrganizationId, productConfig.productType)
        : null;

      if (!productTypeId && productConfig.productType) {
        const msg = `No ProductType match for "${productConfig.productType}". Check ProductTypes.code. OrganizationId: ${activeOrganizationId}`;
        console.error("❌", msg, { 
          productType: productConfig.productType, 
          organizationId: activeOrganizationId 
        });
        useUIStore.getState().addNotification({
          type: "error",
          title: "Product Type Not Found",
          message: msg,
        });
        return; // NO sigas: BOM/pricing dependen de esto
      }

      // ✅ Nuevo flujo: si ya existe quote_line_id (draft), finalizar esa línea
      if (draftQuoteLineId) {
        const bomTemplateId = (productConfig as any).bom_template_id || null;
        try {
          await finalizeQuoteLineFromConfiguredProduct({
            organizationId: activeOrganizationId,
            quoteLineId: draftQuoteLineId,
            configuredProductId,
            quantity,
            discountPct: 0,
            bom_template_id: bomTemplateId,
            product_type_id: productTypeId,
            catalog_item_id: rollItemId || null,
            name: catalogItem?.name || null,
            sku: catalogItem?.sku || configuredProductData.roll_sku || null,
            collection_name: configuredProductData.roll_collection_name || catalogItem?.collection_name || null,
            variant_name: configuredProductData.roll_variant_name || catalogItem?.variant_name || null,
            area,
            position,
            width_m,
            height_m,
            hardware_color: (productConfig as any).hardware_color || (productConfig as any).hardwareColor || null,
            cassette: (productConfig as any).cassette || false,
            side_channel: (productConfig as any).side_channel || false,
            drive_type: (productConfig as any).operation_type || (productConfig as any).drive_type || null,
            tube_type: (productConfig as any).tube_type || null,
            bottom_rail_type: (productConfig as any).bottom_rail_type || null,
          });

          useUIStore.getState().addNotification({
            type: 'success',
            title: 'Success',
            message: 'Quote line finalized successfully',
          });
          refetchLines();
          setShowConfigurator(false);
          setEditingLineId(null);
          setInitialLineConfig(undefined);
          clearConfiguratorDraft();
          return;
        } catch (finalizeError: any) {
          useUIStore.getState().addNotification({
            type: 'error',
            title: 'Finalize Error',
            message: finalizeError?.message || 'Failed to finalize quote line',
          });
          return;
        }
      }
      // ✅ Usar datos del ConfiguredProduct (prioridad) o catalogItem
      collectionName = configuredProductData.roll_collection_name || catalogItem?.collection_name || null;
      variantName = configuredProductData.roll_variant_name || catalogItem?.variant_name || null;

      // Determine measure_basis based on item category
      // Get category code to determine if it's area-based (FABRIC) or linear-based (tube, cassette, etc.)
      let measureBasis: 'area' | 'linear' = 'area'; // Default to area
      let computedQty: number = quantity; // Default fallback
      
      if (catalogItem?.item_category_id) {
        const { data: itemCategory } = await supabase
          .from('ItemCategories')
          .select('code')
          .eq('id', catalogItem.item_category_id)
          .eq('deleted', false)
          .maybeSingle();
        
        if (itemCategory?.code) {
          const categoryCode = itemCategory.code.toUpperCase();
          // FABRIC is area-based (width × height)
          // All other categories (COMP-TUBE, COMP-CASSETTE, COMP-BOTTOM-BAR, COMP-SIDE, etc.) are linear (width only)
          if (categoryCode.includes('FABRIC')) {
            measureBasis = 'area';
            // For area: computed_qty = width_m × height_m
            computedQty = width_m && height_m ? width_m * height_m : quantity;
        } else {
            measureBasis = 'linear';
            // For linear: computed_qty = width_m (or height_m if width is not available)
            computedQty = width_m || height_m || quantity;
        }
        } else {
          // If category not found, default to area calculation
          measureBasis = 'area';
          computedQty = width_m && height_m ? width_m * height_m : quantity;
        }
      } else {
        // If no category, default to area calculation
        measureBasis = 'area';
        computedQty = width_m && height_m ? width_m * height_m : quantity;
      }

      // Discount from dealer's tier (DealerTiers: Platinum/Gold/Silver/Bronze)
      const discountPct = getDealerTierDiscountPct(dealerInfo?.dealer_tier_id ?? null, dealerTiers);
      
      // ✅ Verificar si hay ConfiguredProduct
      const hasConfiguredProduct = !!configuredProductId;
      
      // ✅ PRIORIDAD 1: Si existe ConfiguredProduct, usar roll_plus_bom_total como MSRP
      let listPrice = msrpSaleOut || 0;
      
      if (hasConfiguredProduct && configuredProductId) {
        if (configuredProductTotalsFromConfig?.roll_plus_bom_total) {
          // Usar roll_plus_bom_total desde config si está disponible
          listPrice = configuredProductTotalsFromConfig.roll_plus_bom_total;
        } else {
          // Si no viene en config, obtener desde DB
          const { data: cpData } = await supabase
            .from('ConfiguredProducts')
            .select('roll_plus_bom_total')
            .eq('id', configuredProductId)
            .eq('organization_id', activeOrganizationId)
            .eq('deleted', false)
            .maybeSingle();
          
          if (cpData?.roll_plus_bom_total) {
            listPrice = cpData.roll_plus_bom_total;
          }
        }
      }
      
      // ✅ Si no hay roll ni ConfiguredProduct, list_unit_price_snapshot = 0
      // El precio de roll se calcula aparte cuando exista

        // Calculate net price (dealer tier discount + margin floor)
        const categoryMargin: number | null = null;
      const pricingResult = calculateQuoteLinePrice(
        {
          msrp: msrpSaleOut,
          cost_exw: catalogItem?.cost_exw || null,
          labor_cost_per_unit: null,
          shipping_cost_per_unit: null,
          freight_cost: null,
          handling_cost: null,
          import_tax_pct: null,
          default_margin_pct: catalogItem?.default_margin_pct || null,
        },
        discountPct,
        costSettings || null,
        categoryMargin
      );

      // Net unit price (distributor pays this)
      const netUnitPrice = pricingResult.unitPrice;
      
        // Line total (si no hay roll, será 0)
        const lineTotal = netUnitPrice * computedQty;
        
        // Debug log for pricing calculation
        if (import.meta.env.DEV) {
          console.log('QuoteNew: Pricing calculation', {
            rollItemId: rollItemId || 'none (draft without roll)',
            configured_product_id: configuredProductId,
            sku: catalogItem?.sku || 'N/A',
            measureBasis,
            width_m,
            height_m,
            quantity,
            computedQty,
            listPrice,
            netUnitPrice,
            lineTotal,
            categoryCode: catalogItem?.item_category_id ? 'fetched' : 'none'
          });
        }

      // ✅ NORMALIZE CONFIG using new helper
      normalized = normalizeConfiguratorConfig(productConfig);
      
      // Debug log in development
      if (import.meta.env.DEV) {
        console.log('QuoteNew: Normalized config', {
          rawConfig: productConfig,
          normalized,
          optionsToSave: normalized.options,
        });
      }

      // ✅ QuoteLine completo (después de ejecutar FIX_COMPLETO_BOM_FINAL.sql)
      // ✅ NUEVO: Si viene de ConfiguredProduct, agregar configured_product_id al metadata
      const configuredProductIdForMetadata = (productConfig as any).configured_product_id;
      const configuredProductTotalsForMetadata = (productConfig as any).configured_product_totals;
      
      const quoteLineMetadata: Record<string, any> = {};
      if (configuredProductIdForMetadata) {
        quoteLineMetadata.configured_product_id = configuredProductIdForMetadata;
        if (configuredProductTotalsForMetadata) {
          quoteLineMetadata.configured_product_totals = configuredProductTotalsForMetadata;
        }
      }
      
      const quoteLineData: Record<string, any> = {
        quote_id: quoteId,
        catalog_item_id: rollItemId,
        name: catalogItem?.name || null,
        sku: catalogItem?.sku || configuredProductData?.roll_sku || null,
        quantity: quantity,
        width_m,
        height_m,
        area,
        position,
        fabric_drop: (productConfig as any).fabricDrop ?? (productConfig as any).drop_type ?? null,
        installation_type: (productConfig as any).installationType ?? null,
        installation_location: (productConfig as any).installationLocation ?? null,
        sqm: width_m && height_m ? width_m * height_m : null,
        collection_name: collectionName,
        variant_name: variantName,
        product_type: productConfig.productType || null,
        bom_template_id: normalized.quoteLine.bom_template_id,
        hardware_color: normalized.quoteLine.hardware_color,
        cassette: normalized.quoteLine.cassette,
        side_channel: normalized.quoteLine.side_channel,
        drive_type: normalized.quoteLine.drive_type,
        // ✅ Usar roll_plus_bom_total desde ConfiguredProduct como MSRP (MSRP sale_out)
        msrp: listPrice, // listPrice ahora viene de ConfiguredProduct.roll_plus_bom_total
        net_price: netUnitPrice,
        cost_exw: catalogItem?.cost_exw || 0,
        total_cost: pricingResult.totalUnitCost * computedQty,
        discount_pct: pricingResult.discountPct,
        applied_margin_pct: pricingResult.totalUnitCost > 0 && netUnitPrice > 0
          ? ((netUnitPrice - pricingResult.totalUnitCost) / netUnitPrice * 100)
          : null,
        default_margin_pct: catalogItem?.default_margin_pct || null,
        ...(Object.keys(quoteLineMetadata).length > 0 ? { metadata: quoteLineMetadata } : {}),
      };
      // ✅ Solo columnas que existen en QuoteLines (pricing/cost viene de CatalogItemsMSRP y snapshots)
      const allowedQuoteLineFields = new Set([
        'quote_id',
        'catalog_item_id',
        'name',
        'sku',
        'quantity',
        'width_m',
        'height_m',
        'collection_name',
        'variant_name',
        'bom_template_id',
        'msrp',
        'total_cost',
        'area',
        'position',
        'fabric_drop',
        'installation_type',
        'installation_location',
      ]);
      const sanitizedQuoteLineData = Object.fromEntries(
        Object.entries(quoteLineData).filter(([key]) => allowedQuoteLineFields.has(key))
      );

      finalLineId = undefined; // ADD path: set below (RPC result or newLine.id)

      shouldUseSnapshotService = configuredProductId && !editingLineId;

      if (shouldUseSnapshotService) {
        // ═══════════════════════════════════════════════════════════════════
        // ✅ NUEVA ARQUITECTURA: Usar RPC commit_configured_product_to_quote_line
        // Esta RPC hace TODO en una sola transacción:
        // 1. Valida ConfiguredProduct pertenece a la org
        // 2. Crea QuoteLine con snapshots de precios
        // 3. Crea BOMInstance automáticamente
        // ═══════════════════════════════════════════════════════════════════
        try {
          if (!quoteId) {
            throw new Error('quoteId is required to create QuoteLine');
          }
          
          if (import.meta.env.DEV) {
            console.debug('[QuoteNew] Using commit_configured_product_to_quote_line RPC', {
              organization_id: activeOrganizationId,
              quote_id: quoteId,
              configured_product_id: configuredProductId,
              position: productConfig.position,
              area: productConfig.area,
            });
          }

          // ✅ Asegurar que ConfiguredProducts tenga totales actualizados antes del commit
          // (evita QuoteLine con precio 0 cuando bom_preview_snapshot no está persistido)
          try {
            await recalculateConfiguredProductTotals(configuredProductId);
          } catch (_) {
            // Ignorar: la RPC commit puede recalcular internamente si total es 0
          }

          // ✅ Llamar la nueva RPC (con fallback automático si no existe)
          const result = await commitConfiguredProduct({
            organization_id: activeOrganizationId,
            quote_id: quoteId!,
            configured_product_id: configuredProductId,
            dealer_id: null,
            position: productConfig.position != null ? String(productConfig.position) : null,
            area: productConfig.area != null ? String(productConfig.area) : null,
            fabric_drop: (productConfig as any).fabricDrop ?? (productConfig as any).drop_type ?? null,
            installation_type: (productConfig as any).installationType ?? null,
            installation_location: (productConfig as any).installationLocation ?? null,
          });

          finalLineId = result.quote_line_id;

          // ✅ Persistir config_snapshot canónico del CP en la QuoteLine.
          // La RPC commit_configured_product_to_quote_line NO escribe config_snapshot,
          // por lo que sin esto las líneas duplicadas/nuevas quedan sin snapshot congelado
          // (medidas/paneles) y QuoteDetail no puede mostrarlos correctamente.
          if (finalLineId) {
            try {
              const { data: cpSnapRow } = await supabase
                .from('ConfiguredProducts')
                .select('config_snapshot')
                .eq('id', configuredProductId)
                .eq('organization_id', activeOrganizationId)
                .maybeSingle();
              if (cpSnapRow?.config_snapshot) {
                await supabase
                  .from('QuoteLines')
                  .update({ config_snapshot: cpSnapRow.config_snapshot })
                  .eq('id', finalLineId)
                  .eq('organization_id', activeOrganizationId);
              }
            } catch (snapErr) {
              if (import.meta.env.DEV) console.warn('[QuoteNew] persist config_snapshot (add path) failed:', snapErr);
            }
          }

          // ✅ Precio en QuoteLine: 1) sync desde ConfiguredProduct 2) fallback con valor del Review
          const snapshot = (productConfig as any).bom_preview_snapshot;
          const totalsFromConfig = (productConfig as any).configured_product_totals;
          const selectedSnapshotTotals = computeSelectedSnapshotTotals(snapshot);
          const totalMsrpFromReview =
            (selectedSnapshotTotals?.totalMsrp != null && Number(selectedSnapshotTotals.totalMsrp) > 0)
              ? Number(selectedSnapshotTotals.totalMsrp)
              : (totalsFromConfig?.total_msrp != null && Number(totalsFromConfig.total_msrp) > 0)
                ? Number(totalsFromConfig.total_msrp)
                : null;

          if (finalLineId) {
            const { error: syncErr } = await supabase.rpc('sync_quote_line_pricing_from_configured_product', {
              p_quote_line_id: finalLineId,
            });
            if (syncErr) {
              if (import.meta.env.DEV) {
                console.warn('[QuoteNew] sync_quote_line_pricing_from_configured_product:', syncErr);
              }
              // Si sync falla, intentar fallback con el total que vimos en Review
              if (totalMsrpFromReview != null && totalMsrpFromReview > 0) {
                const { error: setErr } = await supabase.rpc('set_quote_line_msrp_from_value', {
                  p_quote_line_id: finalLineId,
                  p_total_msrp: totalMsrpFromReview,
                });
                if (setErr && import.meta.env.DEV) {
                  console.warn('[QuoteNew] set_quote_line_msrp_from_value fallback:', setErr);
                }
              }
            } else if (totalMsrpFromReview != null && totalMsrpFromReview > 0) {
              // Asegurar que el valor del Review quede guardado (por si sync escribió 0)
              await supabase.rpc('set_quote_line_msrp_from_value', {
                p_quote_line_id: finalLineId,
                p_total_msrp: totalMsrpFromReview,
              });
            }
          }

          useUIStore.getState().addNotification({
            type: 'success',
            title: 'Success',
            message: 'Quote line added successfully with BOM',
          });

          if (import.meta.env.DEV) {
            console.log('[QuoteNew] QuoteLine created via RPC:', {
              quoteLineId: result.quote_line_id,
              bomInstanceId: result.bom_instance_id,
            });
          }

          // ✅ La RPC ya creó QuoteLine + BOMInstance + snapshots
          // Refrescar y retornar
          refetchLines();
          return;
        } catch (commitError: any) {
          console.error('[QuoteNew] Error creating QuoteLine via RPC:', commitError);
          useUIStore.getState().addNotification({
            type: 'error',
            title: 'Error',
            message: commitError.message || 'Failed to create quote line',
          });
          return;
        }
      } else {
        // Create new line (legacy flow - sin ConfiguredProduct)
        const { data: newLine, error: insertError } = await supabase
          .from('QuoteLines')
          .insert({
            ...sanitizedQuoteLineData,
            organization_id: activeOrganizationId,
          })
          .select('id')
          .single();

        if (insertError) throw insertError;
        if (!newLine?.id) throw new Error('Failed to create quote line');

        finalLineId = newLine.id;

        useUIStore.getState().addNotification({
          type: 'success',
          title: 'Success',
          message: 'Quote line added successfully',
        });
      }
      } // end else (ADD path)

      // ✅ Guardar roll como QuoteLineComponent (kind='selection', component_role='fabric')
      if (finalLineId && rollItemId) {
        try {
          // Check if catalog item is roll
          const { data: itemCheck } = await supabase
            .from('CatalogItems')
            .select('is_roll')
            .eq('id', rollItemId)
            .or(`organization_id.eq.${activeOrganizationId},organization_id.is.null`)
            .eq('is_active', true)
            .maybeSingle();
          
          if (itemCheck?.is_roll) {
            const fabricRotation = (productConfig as any).fabric_rotation || (productConfig as any).roll_rotation || false;
            const fabricHeatseal = (productConfig as any).fabric_heatseal || (productConfig as any).roll_heatseal || false;
            
            if (fabricRotation || fabricHeatseal) {
              const { data: existingLine } = await supabase
                .from('QuoteLines')
                .select('metadata')
                .eq('id', finalLineId)
                .eq('organization_id', activeOrganizationId)
                .maybeSingle();

              await supabase
                .from('QuoteLines')
                .update({
                  metadata: {
                    ...(existingLine?.metadata || {}),
                    fabric_rotation: fabricRotation,
                    fabric_heatseal: fabricHeatseal,
                  }
                })
                .eq('id', finalLineId)
                .eq('organization_id', activeOrganizationId);
            }
            
            // Call function to upsert roll component (using legacy function name for compatibility)
            await supabase.rpc('upsert_fabric_quote_line_component', {
              p_quote_line_id: finalLineId,
              p_organization_id: activeOrganizationId,
            });
          }
        } catch (rollError) {
          console.warn('Roll component creation failed:', rollError);
          // Don't fail the whole operation if roll component creation fails
        }
      }

      // ============================================
      // ✅ QuoteLineComponents table removed. Options live in QuoteLines (area, position, drive_type)
      // and in ConfiguredProducts.bom_preview_snapshot. Skip writing to QuoteLineComponents.
      // ============================================
      if (finalLineId) {
        try {
          // STEP 1: (no-op) QuoteLineComponents dropped
          void 0;

          // STEP 2: Build configuration options array
          const configOptions: any[] = [];

          // ✅ Build option rows using normalized.options
          const opts = normalized.options;
          
          // Hardware color
          if (opts.hardware_color) {
            configOptions.push({
              organization_id: activeOrganizationId,
              quote_line_id: finalLineId,
              kind: 'option',
              component_role: 'hardware_color',
              payload: { hardware_color: opts.hardware_color },
              source: 'configured_component',
              catalog_item_id: null,
              deleted: false,
            });
          }

          // Drive type
          if (opts.drive_type) {
            configOptions.push({
              organization_id: activeOrganizationId,
              quote_line_id: finalLineId,
              kind: 'option',
              component_role: 'drive_type',
              payload: { drive_type: opts.drive_type },
              source: 'configured_component',
              catalog_item_id: null,
              deleted: false,
            });
          }

          // Cassette
          if (opts.cassette) {
            configOptions.push({
              organization_id: activeOrganizationId,
              quote_line_id: finalLineId,
              kind: 'option',
              component_role: 'cassette',
              payload: opts.cassette,
              source: 'configured_component',
              catalog_item_id: null,
              deleted: false,
            });
          }

          // Side channels (plural to match DB function)
          if (opts.side_channel) {
            configOptions.push({
              organization_id: activeOrganizationId,
              quote_line_id: finalLineId,
              kind: 'option',
              component_role: 'side_channels',
              payload: opts.side_channel,
              source: 'configured_component',
              catalog_item_id: null,
              deleted: false,
            });
          }

          // Bottom rail type
          if (opts.bottom_rail_type) {
            configOptions.push({
              organization_id: activeOrganizationId,
              quote_line_id: finalLineId,
              kind: 'option',
              component_role: 'bottom_rail_type',
              payload: { bottom_rail_type: opts.bottom_rail_type },
              source: 'configured_component',
              catalog_item_id: null,
              deleted: false,
            });
          }

          // Tube type
          if (opts.tube_type) {
            configOptions.push({
              organization_id: activeOrganizationId,
              quote_line_id: finalLineId,
              kind: 'option',
              component_role: 'tube_type',
              payload: { tube_type: opts.tube_type },
              source: 'configured_component',
              catalog_item_id: null,
              deleted: false,
            });
          }

          // Operating system variant removed from UI (do not store)

          // Note: drive_manual and remote_control are not in the normalized options
          // They would be handled separately if needed in the future

          // STEP 3: (skipped) QuoteLineComponents table dropped
          if (configOptions.length > 0 && false) {
            const { error: optionsError } = await supabase
              .from('QuoteLineComponents')
              .insert(configOptions);

            if (optionsError) {
              console.error('Error saving config options:', optionsError);
              throw new Error('Failed to save configuration options');
            }

            if (import.meta.env.DEV) {
              console.log('✅ Saved configuration options:', {
                quoteLineId: finalLineId,
                optionsCount: configOptions.length,
                options: configOptions.map(o => ({ role: o.component_role, payload: o.payload }))
              });
            }
          }

          // ✅ STEP 3.5: Save SKU SELECTIONS (kind='selection') - PARENT components
          // ✅ DECISIÓN FINAL: Guardar SKUs seleccionados incluyendo fabric
          const skuSelections: any[] = [];

          // Fabric (si fue seleccionado)
          const fabricItemId = rollItemId ?? catalogItem?.id ?? null;
          if (fabricItemId) {
            skuSelections.push({
              organization_id: activeOrganizationId,
              quote_line_id: finalLineId,
              kind: 'selection',
              component_role: 'fabric',
              catalog_item_id: fabricItemId,
              payload: { 
                sku: catalogItem?.sku || null,
                collection: collectionName,
                variant: variantName,
              },
              source: 'configured_component',
              deleted: false,
            });
          }

          // Motor
          if ((productConfig as any).motor_item_id) {
            skuSelections.push({
              organization_id: activeOrganizationId,
              quote_line_id: finalLineId,
              kind: 'selection',
              component_role: 'motor',
              catalog_item_id: (productConfig as any).motor_item_id,
              payload: { sku: (productConfig as any).motor_sku || null },
              source: 'configured_component',
              deleted: false,
            });
          }

          // Drive (manual)
          if ((productConfig as any).drive_item_id) {
            skuSelections.push({
              organization_id: activeOrganizationId,
              quote_line_id: finalLineId,
              kind: 'selection',
              component_role: 'drive',
              catalog_item_id: (productConfig as any).drive_item_id,
              payload: { sku: (productConfig as any).drive_sku || null },
              source: 'configured_component',
              deleted: false,
            });
          }

          // Bottom Bar
          if ((productConfig as any).bottom_bar_item_id) {
            skuSelections.push({
              organization_id: activeOrganizationId,
              quote_line_id: finalLineId,
              kind: 'selection',
              component_role: 'bottom_bar',
              catalog_item_id: (productConfig as any).bottom_bar_item_id,
              payload: { sku: (productConfig as any).bottom_bar_sku || null },
              source: 'configured_component',
              deleted: false,
            });
          }

          // Headbox (Cassette)
          if ((productConfig as any).headbox_item_id) {
            skuSelections.push({
              organization_id: activeOrganizationId,
              quote_line_id: finalLineId,
              kind: 'selection',
              component_role: 'headbox',
              catalog_item_id: (productConfig as any).headbox_item_id,
              payload: { sku: (productConfig as any).headbox_sku || null },
              source: 'configured_component',
              deleted: false,
            });
          }

          // Tube
          if ((productConfig as any).tube_item_id) {
            skuSelections.push({
              organization_id: activeOrganizationId,
              quote_line_id: finalLineId,
              kind: 'selection',
              component_role: 'tube',
              catalog_item_id: (productConfig as any).tube_item_id,
              payload: { sku: (productConfig as any).tube_sku || null },
              source: 'configured_component',
              deleted: false,
            });
          }

          // Side Channel
          if ((productConfig as any).side_channel_item_id) {
            skuSelections.push({
              organization_id: activeOrganizationId,
              quote_line_id: finalLineId,
              kind: 'selection',
              component_role: 'side_channel',
              catalog_item_id: (productConfig as any).side_channel_item_id,
              payload: { sku: (productConfig as any).side_channel_sku || null },
              source: 'configured_component',
              deleted: false,
            });
          }

          // Bottom Channel
          if ((productConfig as any).bottom_channel_item_id) {
            skuSelections.push({
              organization_id: activeOrganizationId,
              quote_line_id: finalLineId,
              kind: 'selection',
              component_role: 'bottom_channel',
              catalog_item_id: (productConfig as any).bottom_channel_item_id,
              payload: { sku: (productConfig as any).bottom_channel_sku || null },
              source: 'configured_component',
              deleted: false,
            });
          }

          // Insert SKU selections
          if (skuSelections.length > 0) {
            const { error: selectionsError } = (false && await supabase
              .from('QuoteLineComponents')
              .insert(skuSelections)) || { error: null };

            if (selectionsError) {
              console.error('Error saving SKU selections:', selectionsError);
              throw new Error('Failed to save SKU selections');
            }

            if (import.meta.env.DEV) {
              console.log('✅ Saved SKU selections:', {
                quoteLineId: finalLineId,
                selectionsCount: skuSelections.length,
                selections: skuSelections.map(s => ({ role: s.component_role, itemId: s.catalog_item_id }))
              });
            }
          }

          // ✅ NUEVO: Si se usó el servicio de snapshots, el BOM ya fue creado
          // NO generar BOM manualmente si se usó createQuoteLineFromConfiguredProduct
          if (shouldUseSnapshotService) {
            // El servicio ya creó el BOMInstance y calculó precios
            // Solo refrescar líneas y terminar
            await refetchLines();
            return;
          }

          // ✅ NUEVO: Si viene de ConfiguredProduct, usar totals del preview
          // Skip BOM generation si ya existe configured_product_id
          const configuredProductId = (productConfig as any).configured_product_id;
          const configuredProductTotals = (productConfig as any).configured_product_totals;

          // STEP 4: Generate BOM Instance (using NEW slots-based function)
          // ✅ NUEVO: Usar generate_bom_from_slots() que NO usa heurísticas
          // SIEMPRE generar BOM para QuoteLine (aunque ConfiguredProduct ya lo tenga, QuoteLine necesita su propio BOMInstance)
          if (productTypeId) {
            // ====================================================
            // DEBUG: BOM Template Resolution
            // ====================================================
            if (import.meta.env.DEV) {
              console.group('🔍 DEBUG: BOM Template Resolution');
              
              // 1. Verificar ProductType
              console.log('📋 ProductType:', {
                productTypeId,
                productType: productConfig.productType,
                organizationId: activeOrganizationId,
              });
              
              // 2. Obtener hardware_color (QuoteLineComponents eliminada; fallback null)
              let hardwareColorData: { payload?: { hardware_color?: string } } | null = null;
              const hwRes = await supabase.from('QuoteLineComponents').select('payload').eq('quote_line_id', finalLineId).eq('component_role', 'hardware_color').eq('kind', 'option').eq('deleted', false).maybeSingle();
              if (!hwRes.error) hardwareColorData = hwRes.data;
              
              const hardwareColor = hardwareColorData?.payload?.hardware_color || null;
              console.log('🎨 Hardware Color:', hardwareColor);
              
              // 3. Obtener selecciones SKU del usuario
              let userSelections: { component_role: string; catalog_item_id: string }[] = [];
              const selRes = await supabase.from('QuoteLineComponents').select('component_role, catalog_item_id').eq('quote_line_id', finalLineId).eq('kind', 'selection').eq('deleted', false);
              if (!selRes.error && selRes.data) userSelections = selRes.data;

              console.log('🛒 User SKU Selections:', userSelections || []);
              
              // 4. Listar todos los BOM Templates disponibles
              const { data: availableTemplates } = await supabase
                .from('BOMTemplates')
                .select('id, code, name, color, product_type_id, active, deleted, archived')
                .eq('organization_id', activeOrganizationId)
                .eq('product_type_id', productTypeId)
                .eq('deleted', false)
                .eq('archived', false)
                .eq('active', true);
              
              console.log('📦 Available BOM Templates:', availableTemplates || []);
              
              // 5. Para cada template, ver sus slots
              if (availableTemplates && availableTemplates.length > 0) {
                for (const template of availableTemplates) {
                  const { data: slots } = await supabase
                    .from('BOMTemplateSlots')
                    .select('item_role, required, catalog_item_id')
                    .eq('bom_template_id', template.id)
                    .eq('organization_id', activeOrganizationId);
                  
                  const templateColor = template.color ? template.color.toLowerCase().trim() : null;
                  const userColor = hardwareColor ? hardwareColor.toLowerCase().trim() : null;
                  
                  console.log(`📋 Template ${template.code} (${template.id}):`, {
                    color: template.color,
                    slots: slots || [],
                    slotCount: slots?.length || 0,
                    matchesColor: userColor ? (templateColor === userColor) : true,
                  });
                }
              }
              
              // 6. Llamar a la función de matching y ver qué retorna
              const { data: matchedTemplateId, error: matchError } = await supabase.rpc(
                'select_best_bom_template_for_quote_line',
                {
                  p_org_id: activeOrganizationId,
                  p_product_type_id: productTypeId,
                  p_quote_line_id: finalLineId,
                }
              );
              
              console.log('✅ Matched BOM Template:', {
                templateId: matchedTemplateId,
                error: matchError ? safeErr(matchError) : null,
              });
              
              if (matchedTemplateId) {
                const { data: matchedTemplate } = await supabase
                  .from('BOMTemplates')
                  .select('id, code, name, color, product_type_id')
                  .eq('id', matchedTemplateId)
                  .maybeSingle();
                
                console.log('📋 Matched Template Details:', matchedTemplate);
              } else {
                console.warn('⚠️ NO BOM Template matched!');
              }
              
              console.groupEnd();
            }

            const rpcArgs = {
              p_org_id: activeOrganizationId,
              p_quote_line_id: finalLineId,
              p_product_type_id: productTypeId,
            };

            if (import.meta.env.DEV) {
              console.log("🔧 RPC generate_bom_from_slots args:", rpcArgs);
            }

            const { data: bomInstanceId, error: bomError } = await supabase.rpc(
              'generate_bom_from_slots',
              rpcArgs
            );

            if (bomError) {
              console.error("❌ RPC generate_bom_from_slots failed:", safeErr(bomError));
              
              const errorMsg = 
                (bomError.message ?? "Unknown RPC error") +
                (bomError.details ? ` | ${bomError.details}` : "") +
                (bomError.hint ? ` | Hint: ${bomError.hint}` : "");

              useUIStore.getState().addNotification({
                type: 'error',
                title: 'BOM Generation Failed',
                message: errorMsg,
              });

              // IMPORTANT: stop aquí (si sigues a pricing, vas a 0 o inconsistente)
              return;
            }

            if (import.meta.env.DEV) {
              console.log("✅ RPC generate_bom_from_slots OK:", bomInstanceId);
            }

            if (bomInstanceId) {
              if (import.meta.env.DEV) {
                console.log('✅ BOM Instance created (from slots):', bomInstanceId);
              }

              // STEP 5: Calcular precio total del BOM (C) - Función robusta con fallbacks
              try {
                const pricing = await priceFromBOMInstance({
                  supabase,
                  bomInstanceId,
                  organizationId: activeOrganizationId,
                });

                // (C1) Verificar si hay líneas sin resolved_part_id
                if (pricing.linesCount > 0 && pricing.pricedCount === 0) {
                  useUIStore.getState().addNotification({
                    type: "warning",
                    title: "Pricing is zero",
                    message:
                      `BOM has ${pricing.linesCount} lines, but no priced items. ` +
                      `Missing parts: ${pricing.missingParts}. Check CatalogItemsMSRP for pricing data.`,
                  });
                }

                // ✅ OBTENER DATOS DESDE LA BASE DE DATOS (después de guardar)
                // 1. Obtener QuoteLine con medidas actualizadas
                const { data: savedQuoteLine } = await supabase
                  .from('QuoteLines')
                  .select('width_m, height_m, quantity')
                  .eq('id', finalLineId)
                  .eq('organization_id', activeOrganizationId)
                  .maybeSingle();

                const savedWidth_m = savedQuoteLine?.width_m || width_m || 0;
                const savedHeight_m = savedQuoteLine?.height_m || height_m || 0;
                const savedQuantity = savedQuoteLine?.quantity || quantity || 1;

                // 2. Fabric: usar catalog_item_id de QuoteLine (tabla QuoteLineComponents eliminada)
                // Fabric: QuoteLineComponents eliminada; usar catalog_item_id de QuoteLine
                let savedFabricItemId: string | null = null;
                const fabricRes = await supabase.from('QuoteLineComponents').select('catalog_item_id').eq('quote_line_id', finalLineId).eq('organization_id', activeOrganizationId).eq('kind', 'selection').eq('component_role', 'fabric').eq('deleted', false).maybeSingle();
                if (!fabricRes.error && fabricRes.data?.catalog_item_id) {
                  savedFabricItemId = fabricRes.data.catalog_item_id;
                } else {
                  const { data: ql } = await supabase.from('QuoteLines').select('catalog_item_id').eq('id', finalLineId).maybeSingle();
                  savedFabricItemId = ql?.catalog_item_id || null;
                }

                // 3. Obtener datos del Fabric (si existe)
                let savedCatalogItem: any = null;
                let savedMsrpSaleOut: number | null = null;
                
                if (savedFabricItemId) {
                  const { data: fabricData } = await supabase
                    .from('CatalogItems')
                    .select('collection_name, variant_name, cost_exw, default_margin_pct, uom, item_category_id, sku, labor_pct')
                    .eq('id', savedFabricItemId)
                    .or(`organization_id.eq.${activeOrganizationId},organization_id.is.null`)
                    .eq('is_active', true)
                    .maybeSingle();
                  
                  savedCatalogItem = fabricData;

                  if (savedFabricItemId) {
                    const { data: msrpCache } = await supabase
                      .from('CatalogItemsMSRP')
                      .select('msrp')
                      .eq('catalog_item_id', savedFabricItemId)
                      .or(`organization_id.eq.${activeOrganizationId},organization_id.is.null`)
                      .maybeSingle();

                    savedMsrpSaleOut = msrpCache?.msrp || null;
                  }
                }

                // 4. Accessories: QuoteLineComponents eliminada; usar [] si error
                const accRes = await supabase.from('QuoteLineComponents').select('catalog_item_id, qty, unit_cost_exw').eq('quote_line_id', finalLineId).eq('organization_id', activeOrganizationId).eq('deleted', false).or('source.eq.accessory,component_role.eq.accessory');
                const accessories = (accRes.error ? [] : (accRes.data || []));
                const accessoryIds = accessories
                  .map((acc: any) => acc.catalog_item_id)
                  .filter(Boolean) as string[];

                // 5. Obtener MSRP de Accessories
                let accessoriesMsrpTotal = 0;
                if (accessoryIds.length > 0) {
                  const { data: accessoriesMsrp } = await supabase
                    .from('CatalogItemsMSRP')
                    .select('catalog_item_id, msrp')
                    .in('catalog_item_id', accessoryIds)
                    .or(`organization_id.eq.${activeOrganizationId},organization_id.is.null`);

                  const msrpMap = new Map<string, number>();
                  (accessoriesMsrp || []).forEach((r: any) => {
                    msrpMap.set(r.catalog_item_id, Number(r.msrp ?? 0));
                  });

                  accessories.forEach((acc: any) => {
                    const accMsrp = msrpMap.get(acc.catalog_item_id) || 0;
                    const accQty = acc.qty || 1;
                    accessoriesMsrpTotal += accMsrp * accQty;
                  });
                }

                // ✅ FABRIC PRICE: Fabric MSRP (W del Roll total × H) × quantity
                // Fórmula: width_m × height_m × CatalogItemsMSRP.msrp × quantity
                // ====================================================
                // DEBUG: Fabric Pricing
                // ====================================================
                if (import.meta.env.DEV) {
                  console.group('🧵 DEBUG: Fabric Pricing (from DB)');
                  console.log('📏 Measurements (from QuoteLines):', {
                    width_m: savedWidth_m,
                    height_m: savedHeight_m,
                    quantity: savedQuantity,
                    area: savedWidth_m && savedHeight_m ? savedWidth_m * savedHeight_m : null,
                  });
                  console.log('🛒 Fabric Item (from QuoteLineComponents):', {
                    fabricItemId: savedFabricItemId,
                    catalogItem: savedCatalogItem ? {
                      sku: savedCatalogItem.sku,
                      collection_name: savedCatalogItem.collection_name,
                      variant_name: savedCatalogItem.variant_name,
                    } : null,
                  });
                  console.log('💰 MSRP Source:', {
                    msrpSaleOut: savedMsrpSaleOut,
                    source: 'CatalogItemsMSRP.msrp',
                    table: 'CatalogItemsMSRP',
                    column: 'msrp',
                  });
                }
                
                let fabricMsrpTotal = 0;
                if (savedFabricItemId && savedCatalogItem && savedMsrpSaleOut && savedWidth_m && savedHeight_m) {
                  // ✅ Fabric MSRP sale_out (W del Roll total × H) × quantity
                  // width_m = ancho del rollo total, height_m = altura del producto
                  fabricMsrpTotal = savedWidth_m * savedHeight_m * savedMsrpSaleOut * savedQuantity;
                  
                  if (import.meta.env.DEV) {
                    console.log('🧮 Calculation:', {
                      formula: 'width_m × height_m × msrp × quantity',
                      calculation: `${savedWidth_m} × ${savedHeight_m} × ${savedMsrpSaleOut} × ${savedQuantity}`,
                      result: fabricMsrpTotal,
                    });
                  }
                } else {
                  if (import.meta.env.DEV) {
                    console.warn('⚠️ Missing data for fabric calculation:', {
                      hasFabricItemId: !!savedFabricItemId,
                      hasCatalogItem: !!savedCatalogItem,
                      hasMsrpSaleOut: !!savedMsrpSaleOut,
                      hasWidth: !!savedWidth_m,
                      hasHeight: !!savedHeight_m,
                    });
                  }
                }
                
                if (import.meta.env.DEV) {
                  console.groupEnd();
                }

                // ✅ NUEVO: Si existe ConfiguredProduct, usar sus totals en lugar de recalcular
                // Solo calcular si NO viene de ConfiguredProduct (compatibilidad con legacy)
                const hasConfiguredProduct = !!(productConfig as any)?.configured_product_id;
                const configuredProductTotalsFromConfig = (productConfig as any)?.configured_product_totals;
                
                let finalFabricMsrpTotal = fabricMsrpTotal;
                let finalBomTotal = pricing.total;
                let finalFabricPlusBom = fabricMsrpTotal + pricing.total;
                let finalLaborPct = costSettings?.labor_pct || savedCatalogItem?.labor_pct || 0;
                let finalFabricPlusBomWithLabor: number;
                let finalTotalMSRP: number;

                if (hasConfiguredProduct && configuredProductTotalsFromConfig) {
                  // Usar totals del ConfiguredProduct (ya calculados)
                  // ✅ Usar roll_* (fabric_* columns eliminadas)
                  finalFabricMsrpTotal = configuredProductTotalsFromConfig.roll_msrp_total || fabricMsrpTotal;
                  finalBomTotal = configuredProductTotalsFromConfig.bom_total || pricing.total;
                  finalFabricPlusBom = configuredProductTotalsFromConfig.roll_plus_bom_total || finalFabricPlusBom;
                  finalLaborPct = configuredProductTotalsFromConfig.labor_pct || finalLaborPct;
                  
                  if (import.meta.env.DEV) {
                    console.log('[QuoteNew] Using ConfiguredProduct totals:', {
                      configured_product_id: (productConfig as any).configured_product_id,
                      totals: configuredProductTotalsFromConfig,
                      legacy_calculated: {
                        fabric: fabricMsrpTotal,
                        bom: pricing.total,
                        fabricPlusBom: fabricMsrpTotal + pricing.total,
                      },
                    });
                  }
                } else if (hasConfiguredProduct) {
                  // Si no vienen en config, obtener desde DB
                  const configuredProductId = (productConfig as any).configured_product_id;
                  const { data: cpData } = await supabase
                    .from('ConfiguredProducts')
                    .select('roll_msrp_total, bom_total, labor_pct, accessories_total, total_msrp')
                    .eq('id', configuredProductId)
                    .eq('organization_id', activeOrganizationId)
                    .eq('deleted', false)
                    .maybeSingle();

                  if (cpData) {
                    // ✅ Usar roll_* (fabric_* columns eliminadas)
                    finalFabricMsrpTotal = cpData.roll_msrp_total || fabricMsrpTotal;
                    finalBomTotal = cpData.bom_total || pricing.total;
                    finalFabricPlusBom = cpData.roll_plus_bom_total || finalFabricPlusBom;
                    finalLaborPct = cpData.labor_pct || finalLaborPct;
                    
                    if (import.meta.env.DEV) {
                      console.log('[QuoteNew] Loaded ConfiguredProduct totals from DB:', {
                        configured_product_id: configuredProductId,
                        totals: cpData,
                      });
                    }
                  }
                }

                // Normalize labor_pct to decimal (0.05 = 5%, 5 = 5%) to avoid double /100.
                const laborPctDecimal = Number(finalLaborPct) > 1 ? Number(finalLaborPct) / 100 : Number(finalLaborPct);
                const laborPctPercent = laborPctDecimal * 100;

                // ✅ PRIMERO: Sumar Fabric + BOM (sin labor)
                // ✅ SEGUNDO: Aplicar labor_pct a la suma (Fabric + BOM) × (1 + labor_pct_decimal)
                finalFabricPlusBomWithLabor = finalFabricPlusBom * (1 + laborPctDecimal);
                
                // ✅ TERCERO: Sumar Accessories al final
                // PRECIO FINAL = (Fabric + BOM) × (1 + labor_pct) + Accessories
                finalTotalMSRP = finalFabricPlusBomWithLabor + accessoriesMsrpTotal;

                // Mantener variables legacy para compatibilidad
                const fabricPlusBom = finalFabricPlusBom;
                const fabricPlusBomWithLabor = finalFabricPlusBomWithLabor;
                const totalMSRP = finalTotalMSRP;
                const laborPct = laborPctPercent;
                
                // ✅ Costo total (solo para referencia/márgenes, NO precio de venta)
                const fabricCost = savedCatalogItem?.cost_exw ? savedCatalogItem.cost_exw * savedWidth_m * savedHeight_m * savedQuantity : 0;
                const accessoriesCost = accessories.reduce((sum: number, acc: any) => {
                  return sum + (Number(acc.unit_cost_exw || 0) * (acc.qty || 1));
                }, 0);
                const totalCostValue = pricing.totalCost + fabricCost + accessoriesCost;

                // ====================================================
                // DEBUG: Final Pricing Summary
                // ====================================================
                if (import.meta.env.DEV) {
                  console.group('💵 DEBUG: Final Pricing Summary');
                  console.log('🧵 Fabric MSRP:', {
                    total: fabricMsrpTotal,
                    source: 'CatalogItemsMSRP.msrp',
                    calculation: savedFabricItemId && savedCatalogItem && savedMsrpSaleOut && savedWidth_m && savedHeight_m
                      ? `${savedWidth_m} × ${savedHeight_m} × ${savedMsrpSaleOut} × ${savedQuantity} = ${fabricMsrpTotal}`
                      : 'N/A (missing data)',
                  });
                  console.log('🔧 BOM Pricing:', {
                    baseTotal: pricing.total,
                    source: 'CatalogItemsMSRP.msrp (for each BOM component)',
                  });
                  console.log('💰 Fabric + BOM (before labor):', {
                    fabric: fabricMsrpTotal,
                    bom: pricing.total,
                    total: fabricPlusBom,
                  });
                  console.log('🔧 Labor Applied:', {
                    laborPct,
                    fabricPlusBomWithLabor,
                    calculation: `(${fabricMsrpTotal} + ${pricing.total}) × (1 + ${laborPct}%) = ${fabricPlusBomWithLabor}`,
                  });
                  console.log('🎁 Accessories MSRP:', {
                    total: accessoriesMsrpTotal,
                    count: accessories.length,
                    source: 'CatalogItemsMSRP.msrp',
                    items: accessories.map((acc: any) => ({
                      id: acc.catalog_item_id,
                      qty: acc.qty,
                      msrp: acc.catalog_item_id ? 'from CatalogItemsMSRP' : 'N/A',
                    })),
                  });
                  console.log('💰 Final Price:', {
                    totalMSRP,
                    formula: '(Fabric + BOM) × (1 + labor_pct) + Accessories',
                    calculation: `(${fabricMsrpTotal} + ${pricing.total}) × (1 + ${laborPct}%) + ${accessoriesMsrpTotal} = ${totalMSRP}`,
                    breakdown: {
                      fabric: fabricMsrpTotal,
                      bom: pricing.total,
                      fabricPlusBom: fabricPlusBom,
                      fabricPlusBomWithLabor,
                      accessories: accessoriesMsrpTotal,
                      total: totalMSRP,
                    },
                  });
                  console.log('📊 MSRP Sources:', {
                    fabric: 'CatalogItemsMSRP.msrp',
                    bomComponents: 'CatalogItemsMSRP.msrp',
                    accessories: 'CatalogItemsMSRP.msrp',
                    note: 'Todos los precios de venta vienen de CatalogItemsMSRP.msrp',
                  });
                  console.groupEnd();
                }

                // (C3) IMPORTANT: actualiza QuoteLine con verificación
                // ✅ FÓRMULA: Precio Final = Fabric + (BOM × labor_pct)
                // ✅ Fabric = width_m × height_m × CatalogItemsMSRP.msrp × quantity
                // ✅ BOM con labor = BOM total × (1 + labor_pct / 100)
                // ✅ msrp = precio final de venta al cliente (Fabric + BOM con labor)
                // ✅ NUEVO: Si viene de ConfiguredProduct, usar sus totals (ya calculados)
                // ✅ total_cost = costo base total (solo para referencia/márgenes, NO precio de venta)
                
                // ✅ Precio unitario estable: guardar para que no varíe al cambiar solo cantidad
                const savedQty = Math.max(1, savedQuantity || 1);
                const unitMsrpValue = totalMSRP / savedQty;

                // ✅ NUEVO: Si existe configured_product_id, actualizar metadata
                const updateData: Record<string, any> = {
                  msrp: totalMSRP, // ✅ Precio final de venta al cliente = Fabric + (BOM × labor_pct)
                  unit_msrp: unitMsrpValue, // ✅ Precio unitario (igual para qty 1 o 2)
                  net_price: totalMSRP, // ✅ Precio neto (igual a MSRP en este caso)
                  total_cost: totalCostValue, // ✅ Costo total base (solo para referencia/márgenes, NO precio de venta)
                };
                
                // Agregar configured_product_id al metadata si existe
                if (hasConfiguredProduct) {
                  const currentMetadata = (savedQuoteLine as any)?.metadata || {};
                  const configuredProductIdForUpdate = (productConfig as any).configured_product_id;
                  updateData.metadata = {
                    ...currentMetadata,
                    configured_product_id: configuredProductIdForUpdate,
                    ...(configuredProductTotalsFromConfig ? { configured_product_totals: configuredProductTotalsFromConfig } : {}),
                  };
                }
                
                const { error: updErr } = await supabase
                  .from("QuoteLines")
                  .update(updateData)
                  .eq("id", finalLineId)
                  .eq("organization_id", activeOrganizationId);

                if (updErr) {
                  // ✅ FIX: Usar safeErr para evitar [circular] en logs
                  const errorDetails = safeErr(updErr);
                  console.error("❌ QuoteLines update pricing failed", errorDetails);
                  useUIStore.getState().addNotification({
                    type: "error",
                    title: "Pricing update failed",
                    message: errorDetails.message ?? "Could not update QuoteLine pricing.",
                  });
                  return;
                }

                if (import.meta.env.DEV) {
                  console.log('✅ QuoteLine updated with BOM + Fabric + Accessories pricing:', {
                    msrp: totalMSRP, // ✅ Precio final de venta al cliente
                    totalCost: totalCostValue, // ✅ Costo base (NO precio de venta)
                    quantity: savedQuantity,
                    fabricMsrpTotal, // ✅ Fabric = width_m × height_m × msrp × quantity
                    bomMsrpBase: pricing.total, // ✅ BOM MSRP base (de CatalogItemsMSRP.msrp)
                    fabricPlusBom: fabricPlusBom, // ✅ Fabric + BOM (antes de labor)
                    fabricPlusBomWithLabor, // ✅ (Fabric + BOM) × (1 + labor_pct)
                    accessoriesMsrpTotal, // ✅ Accessories MSRP (de CatalogItemsMSRP.msrp)
                    laborPct, // ✅ Porcentaje de labor aplicado
                    bomCostTotal: pricing.totalCost, // ✅ BOM Cost (de CatalogItems.cost_exw)
                    pricedCount: pricing.pricedCount,
                    missingParts: pricing.missingParts,
                    accessoriesCount: accessories.length,
                  });
                }

                // Refrescar las líneas para mostrar los precios actualizados
                await refetchLines();
              } catch (pricingError) {
                // ✅ FIX: Usar safeErr para evitar [circular] en logs
                const errorDetails = safeErr(pricingError);
                console.error('Error calculating BOM pricing:', errorDetails);
                useUIStore.getState().addNotification({
                  type: 'error',
                  title: 'Pricing Calculation Failed',
                  message: errorDetails.message || 'Line saved but pricing could not be calculated from BOM.',
                });
              }
            }
          }
        } catch (bomError) {
          // ✅ FIX: Usar safeErr para evitar [circular] en logs
          const errorDetails = safeErr(bomError);
          console.warn('BOM generation flow failed:', errorDetails);
          // Don't fail the whole operation if BOM generation fails
        }
      }

      // Save accessories as QuoteLineComponents
      const accessories = (productConfig as any).accessories || [];
      if (finalLineId) {
        try {
          // IMPORTANT: Delete old accessories first (when editing)
          // This prevents duplicates and ensures clean state
          const { error: deleteError } = await supabase.from('QuoteLineComponents').update({ deleted: true }).eq('quote_line_id', finalLineId).eq('organization_id', activeOrganizationId).or('source.eq.accessory,component_role.eq.accessory');

          if (deleteError && !deleteError.message?.includes('does not exist') && import.meta.env.DEV) {
            console.warn('Failed to delete old accessories:', deleteError);
          }

          // Insert new accessories if any
          if (accessories.length > 0) {
            // Get catalog items for accessories to get their names and costs
            const accessoryIds = accessories.map((a: any) => a.id).filter(Boolean);
            if (accessoryIds.length > 0) {
              const { data: accessoryItems } = await supabase
                .from('CatalogItems')
                // ✅ FIX: CatalogItems NO tiene columna "msrp" (está en CatalogItemsMSRP)
                .select('id, item_name, sku, cost_exw, default_margin_pct')
                .in('id', accessoryIds)
                .eq('organization_id', activeOrganizationId)
                .eq('is_active', true);

              // Insert accessories as QuoteLineComponents
              const accessoryComponents = accessories.map((acc: any) => {
                const catalogItem = accessoryItems?.find((item: any) => item.id === acc.id);
                // ✅ FIX: Usar cost_exw en lugar de msrp (msrp está en CatalogItemsMSRP)
                const unitCost = acc.price || catalogItem?.cost_exw || 
                  (catalogItem?.cost_exw ? catalogItem.cost_exw * (1 + (catalogItem.default_margin_pct || 50) / 100) : 0);
                
                return {
                  organization_id: activeOrganizationId,
                  quote_line_id: finalLineId,
                  catalog_item_id: acc.id,
                  qty: acc.qty || 1,
                  unit_cost_exw: unitCost,
                  source: 'accessory',
                  component_role: 'accessory',
                  uom: (catalogItem as any)?.uom || 'ea',
                };
              });

              if (accessoryComponents.length > 0) {
                const { error: accessoryError } = await (async () => {
                  try {
                    return await supabase.from('QuoteLineComponents').insert(accessoryComponents);
                  } catch (e) {
                    return { error: e };
                  }
                })();

                if (accessoryError && import.meta.env.DEV) {
                  console.warn('Failed to save accessories:', accessoryError);
                }
              }
            }
          }
        } catch (accessoryError) {
          console.warn('Error saving accessories:', accessoryError);
        }
      }

      // Compute costs
      if (finalLineId) {
        try {
          await supabase.rpc('compute_quote_line_cost', {
            p_quote_line_id: finalLineId,
          });
        } catch (costError) {
          console.warn('Cost computation failed:', costError);
        }
      }

      // Refresh lines
      await refetchLines();
      setShowConfigurator(false);
      setEditingLineId(null);
    } catch (err: any) {
      // Format error message to avoid [circular] reference
      const errorMessage = err?.message || err?.error_description || err?.hint || 'Failed to save quote line';
      const errorDetails = err?.code ? ` (${err.code})` : '';
      console.error('Error saving quote line:', errorMessage + errorDetails, err);
      useUIStore.getState().addNotification({
        type: 'error',
        title: 'Error',
        message: errorMessage + errorDetails,
      });
    }
  };

  const handleDeleteLine = (lineId: string) => {
    setDeleteLineConfirmId(lineId);
  };

  const confirmDeleteLine = async () => {
    const lineId = deleteLineConfirmId;
    if (!lineId) return;

    const scrollY = window.scrollY;
    setIsDeletingLine(true);
    try {
      const { error } = await supabase
        .from('QuoteLines')
        .delete()
        .eq('id', lineId)
        .eq('organization_id', activeOrganizationId);

      if (error) throw error;

      setDeleteLineConfirmId(null);
      await refetchLines();
      requestAnimationFrame(() => window.scrollTo(0, scrollY));
      useUIStore.getState().addNotification({
        type: 'success',
        title: 'Success',
        message: 'Quote line deleted',
      });
    } catch (err: any) {
      console.error('Error deleting line:', err);
      useUIStore.getState().addNotification({
        type: 'error',
        title: 'Error',
        message: err.message || 'Failed to delete quote line',
      });
    } finally {
      setIsDeletingLine(false);
    }
  };

  // Load initial config for Edit: usa getConfigFromQuoteLine (CP/snapshot + fallback) para que las cards muestren la selección guardada
  useEffect(() => {
    const loadLineConfig = async () => {
      if (!editingLineId || !quoteId || !activeOrganizationId) {
        setInitialLineConfig(undefined);
        return;
      }

      try {
        clearConfiguratorDraft();

        const config = await getConfigFromQuoteLine({
          supabase,
          organizationId: activeOrganizationId,
          lineId: editingLineId,
          forEdit: true,
        });
        if (!config) {
          setInitialLineConfig(undefined);
          return;
        }

        setInitialLineConfig(config);
        if (editingLineId) setShowConfigurator(true);
      } catch (err: any) {
        const errorMessage = err?.message || 'Failed to load quote line configuration';
        if (import.meta.env.DEV) console.error('Error loading line config:', { message: errorMessage, code: err?.code, editingLineId, quoteId });
        useUIStore.getState().addNotification({ type: 'error', title: 'Error loading quote line', message: errorMessage + '. Please try again.' });
        setInitialLineConfig(undefined);
      }
    };

    loadLineConfig();
  }, [editingLineId, quoteId, activeOrganizationId]);

  // Handle edit line
  const handleEditLine = (lineId: string) => {
    // Service / custom lines are edited inline (no configurator)
    const target = quoteLines.find((l: any) => l.id === lineId) as any;
    if (target && target.product_type === 'service') {
      if (draftServiceLines.some((d) => d.id === lineId)) return; // already editing
      const eff = getEffectiveLinePrices(target, true, dealerDiscountPctForDisplay);
      const cost = Number(target.unit_cost_total_snapshot ?? 0) || 0;
      setDraftServiceLines((prev) => [
        ...prev,
        {
          id: lineId,
          name: target.name ?? '',
          qty: String(Math.max(1, Number(target.quantity) || 1)),
          unit_cost: cost > 0 ? String(cost) : '',
          markup_pct: target.markup_pct != null ? String(target.markup_pct) : '',
          unit_price: String(eff.unitPrice ?? 0),
          category: (target.custom_category as CustomLineCategory) ?? 'service',
          area: target.area ?? '',
          position: target.position ?? '',
          width_mm: target.width_m != null ? String(Math.round(Number(target.width_m) * 1000)) : '',
          height_mm: target.height_m != null ? String(Math.round(Number(target.height_m) * 1000)) : '',
          product_type_id: (target.custom_category === 'made_to_measure' && target.product_type_id) ? String(target.product_type_id) : '',
          drive: target.drive_type ? String(target.drive_type) : '',
        },
      ]);
      setEditingCustomDraftId(lineId);
      return;
    }
    setEditingLineId(lineId);
    // Don't show configurator immediately - wait for loadLineConfig to finish
    // The useEffect will show it after config is loaded
  };

  // ── Custom / service line handlers ──
  // Create the quote on demand so a Custom Line can be the FIRST line of a quote
  // (no Configured Product required). Returns the quote id, or null if creation is blocked.
  const ensureQuoteExists = async (): Promise<string | null> => {
    if (quoteId) return quoteId;
    if (liveQuoteIdRef.current) return liveQuoteIdRef.current;
    if (!activeOrganizationId) {
      useUIStore.getState().addNotification({ type: 'error', title: 'Error', message: 'No organization selected' });
      return null;
    }
    const effectiveDealerId = userType === 'internal'
      ? (filterDealerId ?? null)
      : (dealerInfo?.id ?? selectedCustomerDealerId ?? filterDealerId ?? null);
    if (userType === 'internal' && !effectiveDealerId) {
      useUIStore.getState().addNotification({
        type: 'error',
        title: 'Dealer required',
        message: 'Select a dealer before creating a quote.',
      });
      return null;
    }

    const data = getValues();
    const nextStatus = data.status || 'draft';
    const buildPayload = (quoteNo: string): any => ({
      quote_no: quoteNo,
      customer_id: data.customer_id || null,
      contact_id: selectedContactId || null,
      status: nextStatus,
      tracking_status: nextStatus === 'approved' ? 'pending_confirmation' : null,
      organization_id: activeOrganizationId,
      dealer_id: effectiveDealerId,
      currency: data.currency || 'USD',
      description: data.description?.trim() || null,
      project_address: data.project_address?.trim() || null,
      notes: data.notes?.trim() || null,
      po_number: data.po_number?.trim() || null,
      exempt_tax: data.exempt_tax ?? false,
    });

    let quoteNo = data.quote_no;
    if (!quoteNo) {
      const { generateNextQuoteNumber } = await import('../../lib/sequential-numbers');
      quoteNo = await generateNextQuoteNumber(activeOrganizationId, effectiveDealerId);
      setValue('quote_no', quoteNo, { shouldValidate: true });
    }

    let created: any = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        created = await createQuote(buildPayload(quoteNo));
        break;
      } catch (e: any) {
        const msg = String(e?.message ?? '').toLowerCase();
        const isQuoteNoDuplicate = msg.includes('quote number') && msg.includes('already exists');
        if (!isQuoteNoDuplicate) throw e;
        const { generateNextQuoteNumber } = await import('../../lib/sequential-numbers');
        quoteNo = await generateNextQuoteNumber(activeOrganizationId, effectiveDealerId);
        setValue('quote_no', quoteNo, { shouldValidate: true });
      }
    }
    if (!created?.id) {
      useUIStore.getState().addNotification({ type: 'error', title: 'Error', message: 'Could not create the quote. Please try again.' });
      return null;
    }

    liveQuoteIdRef.current = created.id;
    setQuoteId(created.id);
    setQuoteData(created);
    if (created.dealer_id && !dealerInfo) {
      const { data: dealer } = await supabase
        .from('Dealers')
        .select('id, dealer_name, dealer_no, dealer_tier_id')
        .eq('id', created.dealer_id)
        .eq('organization_id', activeOrganizationId)
        .eq('deleted', false)
        .maybeSingle();
      if (dealer) {
        setDealerInfo({
          id: dealer.id,
          name: dealer.dealer_name || 'Unknown Dealer',
          number: dealer.dealer_no || null,
          dealer_tier_id: dealer.dealer_tier_id ?? null,
        });
      }
    }
    window.history.replaceState(null, '', `/sales/quotes/${created.id}/edit`);
    return created.id;
  };

  const addCustomLine = () => {
    const newId = `temp-${Date.now()}`;
    setDraftServiceLines((prev) => [
      ...prev,
      { id: newId, name: '', qty: '1', unit_cost: '', markup_pct: '', unit_price: '', category: 'service', area: '', position: '', width_mm: '', height_mm: '', product_type_id: '', drive: '' },
    ]);
    setEditingCustomDraftId(newId);
  };

  // Close the custom-item modal and discard the in-progress draft. For a brand-new line
  // this drops it entirely; for an existing line it discards unsaved edits so the saved
  // row (hidden while editing) reappears unchanged.
  const closeCustomModal = () => {
    const id = editingCustomDraftId;
    setEditingCustomDraftId(null);
    if (id) removeCustomLineDraft(id);
  };

  const updateCustomLineDraft = (id: string, fields: Partial<ServiceLineDraft>) => {
    setDraftServiceLines((prev) =>
      prev.map((d) => {
        if (d.id !== id) return d;
        const next = { ...d, ...fields };
        // When cost or markup changes, re-derive the sale price (unless price was the edited field).
        const touchedCostOrMarkup = 'unit_cost' in fields || 'markup_pct' in fields;
        if (touchedCostOrMarkup && !('unit_price' in fields)) {
          const derived = customLinePriceFromCostMarkup(next.unit_cost, next.markup_pct);
          if (derived !== '') next.unit_price = derived;
        }
        // When price is edited directly, back-solve the markup so performance stays consistent.
        if ('unit_price' in fields) {
          const c = Number(next.unit_cost);
          const p = Number(next.unit_price);
          if (Number.isFinite(c) && c > 0 && Number.isFinite(p)) {
            next.markup_pct = String(Math.round((p / c - 1) * 1000) / 10);
          }
        }
        return next;
      }),
    );
  };

  const removeCustomLineDraft = (id: string) => {
    setDraftServiceLines((prev) => prev.filter((d) => d.id !== id));
  };

  // Persist a single custom/service draft line (insert if new, then price via RPC).
  // Returns the resolved QuoteLine id, or null if skipped/failed.
  const persistCustomLineDraft = async (d: ServiceLineDraft, quoteIdOverride?: string): Promise<string | null> => {
    const targetQuoteId = quoteIdOverride ?? quoteId ?? liveQuoteIdRef.current;
    if (!targetQuoteId || !activeOrganizationId || !d.name.trim()) return null;
    const { data: servicePT } = await supabase
      .from('ProductTypes')
      .select('id')
      .eq('code', 'service')
      .eq('organization_id', activeOrganizationId)
      .single();
    const servicePTId = servicePT?.id ?? null;
    const quoteRow = quoteData as any;

    const qty = Math.max(1, Number(d.qty) || 1);
    const unitCost = Math.max(0, Number(d.unit_cost) || 0);
    const markupPct = Number(d.markup_pct);
    // Sale price: explicit value, else derived from cost × (1 + markup/100).
    const unitPrice = Math.max(
      0,
      Number(d.unit_price) || (unitCost > 0 ? unitCost * (1 + (Number.isFinite(markupPct) ? markupPct : 0) / 100) : 0),
    );
    const isExisting = !d.id.startsWith('temp-');
    let targetId: string | null = isExisting ? d.id : null;
    if (!isExisting) {
      const { data: inserted } = await supabase
        .from('QuoteLines')
        .insert({
          organization_id: activeOrganizationId,
          quote_id: targetQuoteId,
          dealer_id: quoteRow?.dealer_id ?? null,
          product_type: 'service',
          product_type_id: servicePTId,
          name: d.name.trim(),
          quantity: qty,
          area: d.area.trim() || null,
          position: d.position.trim() || null,
        })
        .select('id')
        .single();
      targetId = inserted?.id ?? null;
    }
    if (targetId) {
      const isMadeToMeasure = d.category === MADE_TO_MEASURE_CATEGORY;
      // Inputs are millimeters (like the configurator); store as meters.
      const widthMm = isMadeToMeasure ? Number(d.width_mm) : NaN;
      const heightMm = isMadeToMeasure ? Number(d.height_mm) : NaN;
      await supabase.rpc('set_custom_quote_line_pricing', {
        p_quote_line_id: targetId,
        p_name: d.name.trim(),
        p_unit_cost: unitCost,
        p_markup_pct: Number.isFinite(markupPct) ? markupPct : 0,
        p_unit_price: unitPrice,
        p_qty: qty,
        p_category: d.category || 'service',
        p_area: d.area.trim() || null,
        p_position: d.position.trim() || null,
        p_width_m: Number.isFinite(widthMm) && widthMm > 0 ? widthMm / 1000 : null,
        p_height_m: Number.isFinite(heightMm) && heightMm > 0 ? heightMm / 1000 : null,
      });
      // Made-to-measure lines can carry a Product Type and System Drive so their table
      // columns match regular product lines. Non-MTM lines fall back to the service type.
      await supabase
        .from('QuoteLines')
        .update({
          product_type_id: isMadeToMeasure && d.product_type_id ? d.product_type_id : servicePTId,
          drive_type: isMadeToMeasure && d.drive ? d.drive : null,
        })
        .eq('id', targetId);
    }
    return targetId;
  };

  // Commit ONE draft line immediately so it becomes a real, draggable/reorderable line.
  const commitCustomLine = async (id: string): Promise<void> => {
    const draft = draftServiceLines.find((d) => d.id === id);
    if (!draft) return;
    if (!draft.name.trim()) {
      useUIStore.getState().addNotification({
        type: 'error',
        title: 'Missing description',
        message: 'Add a description before saving the custom line.',
      });
      return;
    }
    setSavingServiceLines(true);
    try {
      // Create the quote on demand if this Custom Line is the first line of the quote.
      const qid = await ensureQuoteExists();
      if (!qid) return; // creation blocked (e.g. missing dealer) → keep the draft, nothing is deleted
      const savedId = await persistCustomLineDraft(draft, qid);
      if (!savedId) return; // persist failed → keep the draft so the user doesn't lose their work
      setDraftServiceLines((prev) => prev.filter((d) => d.id !== id));
      setEditingCustomDraftId(null);
      await refetchLines();
    } finally {
      setSavingServiceLines(false);
    }
  };

  const saveCustomLines = async (): Promise<void> => {
    if (!activeOrganizationId || draftServiceLines.length === 0) return;
    setSavingServiceLines(true);
    try {
      // Create the quote on demand if these Custom Lines are the first lines of the quote.
      const qid = await ensureQuoteExists();
      if (!qid) return; // creation blocked → keep drafts, nothing is deleted
      for (const d of draftServiceLines) {
        if (!d.name.trim()) continue;
        await persistCustomLineDraft(d, qid);
      }
      setDraftServiceLines([]);
      refetchLines();
    } finally {
      setSavingServiceLines(false);
    }
  };

  const handleDuplicateLine = async (lineId: string) => {
    if (!activeOrganizationId) return;
    try {
      clearConfiguratorDraft();
      setEditingLineId(null);

      const DEBUG_PREFILL = import.meta.env.DEV && (window as any).__DEBUG_PREFILL === true;
      if (DEBUG_PREFILL) {
        const lineRow = await supabase.from('QuoteLines').select('id, configured_product_id').eq('id', lineId).eq('organization_id', activeOrganizationId).maybeSingle();
        console.log('[QuoteNew DUPLICATE] opening prefill', { quote_line_id: lineId, configured_product_id: lineRow?.data?.configured_product_id ?? null });
      }

      const config = await getConfigFromQuoteLine({
        supabase,
        organizationId: activeOrganizationId,
        lineId,
        forEdit: false,
      });
      if (!config) {
        useUIStore.getState().addNotification({
          type: 'error',
          title: 'Error',
          message: 'Could not load line to duplicate.',
        });
        return;
      }
      const { quote_line_id: _q, configured_product_id: _c, ...prefillConfig } = config as any;
      if (DEBUG_PREFILL) {
        console.log('[QuoteNew DUPLICATE] getConfigFromQuoteLine result keys', {
          hardware_color: (prefillConfig as any).hardware_color,
          bottom_bar_sku: (prefillConfig as any).bottom_bar_sku,
          bottom_bar_item_id: (prefillConfig as any).bottom_bar_item_id,
          _prefill_source: (prefillConfig as any)._prefill_source,
        });
      }
      if (import.meta.env.DEV && !DEBUG_PREFILL) {
        const m = (prefillConfig as any).measurements;
        const panelsList = (prefillConfig as any).panels ?? m?.panels ?? [];
        const sumPanels = Array.isArray(panelsList) ? panelsList.reduce((s: number, p: any) => s + (p?.width_mm ?? 0), 0) : 0;
        console.debug('[QuoteNew] Duplicate prefill config', {
          width_mm: (prefillConfig as any).width_mm,
          height_mm: (prefillConfig as any).height_mm,
          width_total_mm: m?.width_total_mm,
          panel_count: m?.panel_count,
          sumPanelsMm: sumPanels,
          drive_type: (prefillConfig as any).drive_type,
          operation_type: (prefillConfig as any).operation_type,
          tube_item_id: (prefillConfig as any).tube_item_id,
          drive_item_id: (prefillConfig as any).drive_item_id,
          motor_item_id: (prefillConfig as any).motor_item_id,
          hasMeasurements: !!m,
          panelsLength: panelsList?.length ?? 0,
        });
      }
      setInitialLineConfig(prefillConfig as ProductConfig);
      setShowConfigurator(true);
    } catch (e: any) {
      useUIStore.getState().addNotification({
        type: 'error',
        title: 'Error',
        message: e?.message || 'Failed to load line for duplicate.',
      });
    }
  };

  const commercialLine = useMemo(
    () => quoteLines.find((line: any) => line.id === commercialLineId) ?? null,
    [quoteLines, commercialLineId]
  );

  const commercialPricingPreview = useMemo(() => {
    if (!commercialLine) return null;
    const { qty, baseUnit, baseLine, unitCost } = getCommercialBasePricing(commercialLine, dealerDiscountPctForDisplay);
    if (commercialNonBillable) {
      return {
        qty,
        baseUnit,
        baseLine,
        unitCost,
        discountPct: 100,
        finalUnit: 0,
        finalLine: 0,
        discountAmount: baseLine,
      };
    }

    const pctNum = commercialDiscountPct.trim() !== '' ? Number(commercialDiscountPct) : NaN;
    const targetNum = commercialTargetUnitPrice.trim() !== '' ? Number(commercialTargetUnitPrice) : NaN;
    const hasPct = Number.isFinite(pctNum) && pctNum > 0;
    const hasTarget = Number.isFinite(targetNum) && targetNum >= 0;

    let finalUnit = baseUnit;
    let discountPct = 0;
    if (hasPct) {
      discountPct = Math.min(100, Math.max(0, pctNum));
      finalUnit = baseUnit * (1 - discountPct / 100);
    } else if (hasTarget) {
      finalUnit = Math.max(0, targetNum);
      discountPct = baseUnit > 0 ? Math.min(100, Math.max(0, ((baseUnit - finalUnit) / baseUnit) * 100)) : 0;
    }

    const finalLine = finalUnit * qty;
    return {
      qty,
      baseUnit,
      baseLine,
      unitCost,
      discountPct,
      finalUnit,
      finalLine,
      discountAmount: Math.max(baseLine - finalLine, 0),
    };
  }, [commercialLine, commercialDiscountPct, commercialTargetUnitPrice, commercialNonBillable, dealerDiscountPctForDisplay]);

  const openCommercialAdjustment = (line: any) => {
    const meta = getCommercialAdjustment(line);
    const { baseUnit } = getCommercialBasePricing(line, dealerDiscountPctForDisplay);
    const nonBillable = Boolean(meta?.non_billable);
    const pctCandidate =
      meta?.extra_discount_pct != null
        ? Number(meta.extra_discount_pct)
        : (meta?.effective_discount_pct != null ? Number(meta.effective_discount_pct) : 0);
    const safePct = Number.isFinite(pctCandidate) && pctCandidate > 0 ? pctCandidate : 0;
    const targetFromMeta =
      meta?.applied_unit_dealer_price != null && Number.isFinite(Number(meta.applied_unit_dealer_price))
        ? Number(meta.applied_unit_dealer_price)
        : Math.max(baseUnit * (1 - safePct / 100), 0);

    setCommercialLineId(line.id);
    setCommercialNonBillable(nonBillable);
    setCommercialDiscountPct(nonBillable ? '' : (safePct > 0 ? String(Number(safePct.toFixed(2))) : ''));
    setCommercialTargetUnitPrice(nonBillable ? '0' : String(Number(targetFromMeta.toFixed(2))));
    setCommercialReason(meta?.reason ?? '');
    setCommercialNote(meta?.note ?? '');
  };

  const closeCommercialAdjustment = () => {
    if (savingCommercial) return;
    setCommercialLineId(null);
    setCommercialNonBillable(false);
    setCommercialDiscountPct('');
    setCommercialTargetUnitPrice('');
    setCommercialReason('');
    setCommercialNote('');
  };

  const saveCommercialAdjustment = async () => {
    if (!commercialLineId || !commercialPricingPreview) return;
    const hasDiscount = commercialPricingPreview.discountPct > 0 || commercialNonBillable;
    if (hasDiscount && !commercialReason.trim()) {
      useUIStore.getState().addNotification({
        type: 'error',
        title: 'Reason required',
        message: 'Provide a reason for non-billable or extra discount.',
      });
      return;
    }

    try {
      setSavingCommercial(true);
      const { data: authData } = await supabase.auth.getUser();
      const userId = authData?.user?.id ?? null;
      const userName =
        authData?.user?.user_metadata?.full_name ||
        authData?.user?.user_metadata?.name ||
        authData?.user?.email ||
        null;

      const { error } = await supabase.rpc('apply_quote_line_commercial_adjustment', {
        p_quote_line_id: commercialLineId,
        p_non_billable: commercialNonBillable,
        p_extra_discount_pct: commercialNonBillable ? null : Number(commercialPricingPreview.discountPct.toFixed(4)),
        p_extra_discount_amount: null,
        p_reason: commercialReason.trim() || null,
        p_note: commercialNote.trim() || null,
        p_user_id: userId,
        p_user_name: userName,
      });
      if (error) throw error;

      await refetchLines();
      useUIStore.getState().addNotification({
        type: 'success',
        title: 'Updated',
        message: 'Commercial adjustment saved.',
      });
      closeCommercialAdjustment();
    } catch (err: any) {
      useUIStore.getState().addNotification({
        type: 'error',
        title: 'Adjustment failed',
        message: err?.message ?? 'Failed to save commercial adjustment',
      });
    } finally {
      setSavingCommercial(false);
    }
  };

  const applyGlobalCommercialAdjustment = async () => {
    if (!quoteLines.length) return;
    const globalPct = Number(globalCommercialDiscountPct);
    if (!Number.isFinite(globalPct) || globalPct <= 0 || globalPct > 100) {
      useUIStore.getState().addNotification({
        type: 'error',
        title: 'Invalid global discount',
        message: 'Enter a percentage between 0.01 and 100.',
      });
      return;
    }
    if (!globalCommercialReason.trim()) {
      useUIStore.getState().addNotification({
        type: 'error',
        title: 'Reason required',
        message: 'Provide a reason for the global adjustment.',
      });
      return;
    }

    try {
      setSavingGlobalCommercial(true);
      const { data: authData } = await supabase.auth.getUser();
      const userId = authData?.user?.id ?? null;
      const userName =
        authData?.user?.user_metadata?.full_name ||
        authData?.user?.user_metadata?.name ||
        authData?.user?.email ||
        null;

      let successCount = 0;
      let failCount = 0;

      for (const line of quoteLines) {
        const { error } = await supabase.rpc('apply_quote_line_commercial_adjustment', {
          p_quote_line_id: line.id,
          p_non_billable: false,
          p_extra_discount_pct: Number(globalPct.toFixed(4)),
          p_extra_discount_amount: null,
          p_reason: globalCommercialReason.trim(),
          p_note: globalCommercialNote.trim() || null,
          p_user_id: userId,
          p_user_name: userName,
        });
        if (error) failCount += 1;
        else successCount += 1;
      }

      await refetchLines();
      useUIStore.getState().addNotification({
        type: failCount === 0 ? 'success' : 'warning',
        title: failCount === 0 ? 'Global adjustment applied' : 'Global adjustment completed with warnings',
        message: `${successCount} line(s) updated${failCount ? `, ${failCount} failed` : ''}.`,
      });
      if (failCount === 0) {
        setGlobalCommercialOpen(false);
        setGlobalCommercialDiscountPct('');
        setGlobalCommercialReason('');
        setGlobalCommercialNote('');
      }
    } catch (err: any) {
      useUIStore.getState().addNotification({
        type: 'error',
        title: 'Global adjustment failed',
        message: err?.message ?? 'Failed to apply global commercial adjustment',
      });
    } finally {
      setSavingGlobalCommercial(false);
    }
  };

  // Reorder quote lines (drag-and-drop)
  const handleDragStart = (_e: React.DragEvent, lineId: string) => {
    setDraggedLineId(lineId);
  };
  const handleDragOver = (e: React.DragEvent, lineId: string) => {
    e.preventDefault();
    if (draggedLineId && draggedLineId !== lineId) setDragOverLineId(lineId);
  };
  const handleDragLeave = () => setDragOverLineId(null);
  const handleDrop = async (e: React.DragEvent, targetLineId: string) => {
    e.preventDefault();
    setDragOverLineId(null);
    if (!draggedLineId || draggedLineId === targetLineId || !quoteId) {
      setDraggedLineId(null);
      return;
    }
    try {
      const draggedIndex = quoteLines.findIndex((l: any) => l.id === draggedLineId);
      const targetIndex = quoteLines.findIndex((l: any) => l.id === targetLineId);
      if (draggedIndex === -1 || targetIndex === -1) {
        setDraggedLineId(null);
        return;
      }
      const reordered = [...quoteLines];
      const [removed] = reordered.splice(draggedIndex, 1);
      if (!removed) {
        setDraggedLineId(null);
        return;
      }
      reordered.splice(targetIndex, 0, removed);
      const updates = reordered.map((line: any, index: number) => ({
        id: String(line.id),
        sort_order: index,
      }));
      const { data, error } = await supabase.rpc('update_quote_line_sort_orders', {
        p_quote_id: quoteId,
        p_updates: updates,
      });
      if (error) {
        if (error.code === '42883' || error.message?.includes('does not exist')) {
          const updatePromises = updates.map((u: { id: string; sort_order: number }) =>
            supabase.from('QuoteLines').update({ sort_order: u.sort_order }).eq('id', u.id).eq('quote_id', quoteId)
          );
          const results = await Promise.all(updatePromises);
          if (results.some((r) => r.error)) throw results.find((r) => r.error)?.error ?? error;
        } else throw error;
      }
      refetchLines();
      useUIStore.getState().addNotification({
        type: 'success',
        title: 'Reordered',
        message: 'Quote line order updated.',
      });
    } catch (err: any) {
      useUIStore.getState().addNotification({
        type: 'error',
        title: 'Reorder failed',
        message: err?.message ?? 'Failed to reorder lines',
      });
    } finally {
      setDraggedLineId(null);
    }
  };

  // Handle PDF download: variant 'dealer' (prices by tier) or 'client' (MSRP + optional discount)
  const handleDownloadPDF = async (variant: PDFVariant, clientDiscountPct: number = 0) => {
    if (!quoteId || !quoteData) {
      useUIStore.getState().addNotification({
        type: 'error',
        title: 'Error',
        message: 'Quote data is not available. Save the quote and try again.',
      });
      return;
    }

    try {
      const { data: orgData } = await supabase
        .from('Organizations')
        .select('name')
        .eq('id', activeOrganizationId)
        .maybeSingle();
      const organizationName = orgData?.name || 'Arquiproductos';

      // PDF uses Proposal format; logo is always Arquiproducto from /images (no dealer logo link)
      const tryLogo = async (path: string): Promise<string | undefined> => {
        try {
          const res = await fetch(path, { cache: 'no-store' });
          if (!res.ok) return undefined;
          const blob = await res.blob();
          return new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(reader.result as string);
            reader.onerror = reject;
            reader.readAsDataURL(blob);
          });
        } catch {
          return undefined;
        }
      };
      const logoPaths = [
        '/images/Arquiproductos.png',
        '/images/arquiproductos.png',
        '/images/Arquiproductos.jpg',
        '/images/arquiproductos.jpg',
      ];
      let logoPngBase64: string | undefined;
      for (const path of logoPaths) {
        logoPngBase64 = await tryLogo(path);
        if (logoPngBase64) break;
      }
      let logoWidthPx = 100;
      let logoHeightPx = 100;
      if (logoPngBase64) {
        try {
          const dims = await new Promise<{ w: number; h: number }>((resolve) => {
            const img = new Image();
            img.onload = () => resolve({ w: img.naturalWidth, h: img.naturalHeight });
            img.onerror = () => resolve({ w: 100, h: 100 });
            img.src = logoPngBase64!;
          });
          logoWidthPx = dims.w;
          logoHeightPx = dims.h;
        } catch {
          // keep defaults
        }
      }

      const sellerName =
        (quoteLines[0] as { quote_created_by?: string } | undefined)?.quote_created_by;

      // Dealer data for PDF left block (Dealer, Dealer User, Phone, Address) and header Dealer No
      let dealerName: string | undefined;
      let dealerNo: string | null = null;
      let dealerUser: string | null = null;
      let dealerPhone: string | null = null;
      let dealerAddress: string | null = null;
      const dealerId = quoteData.dealer_id ?? null;
      if (dealerId) {
        const { data: dealer } = await supabase
          .from('Dealers')
          .select('dealer_name, dealer_no, dealer_phone, street_address_line_1, street_address_line_2, city, state, zip_code, country, primary_contact_id')
          .eq('id', dealerId)
          .maybeSingle();
        if (dealer) {
          dealerName = dealer.dealer_name ?? undefined;
          dealerNo = (dealer as { dealer_no?: string | null }).dealer_no ?? null;
          dealerPhone = dealer.dealer_phone ?? null;
          dealerAddress = [
            dealer.street_address_line_1,
            dealer.street_address_line_2,
            [dealer.city, dealer.state, dealer.zip_code].filter(Boolean).join(', '),
            dealer.country,
          ]
            .filter(Boolean)
            .join('\n') || null;
          if (dealer.primary_contact_id) {
            const { data: pc } = await supabase
              .from('DirectoryContacts')
              .select('contact_name')
              .eq('id', dealer.primary_contact_id)
              .maybeSingle();
            dealerUser = (pc as { contact_name?: string } | null)?.contact_name ?? null;
          }
          if (!dealerUser) dealerUser = sellerName ?? null;
        }
      }
      if (!dealerName) dealerName = organizationName;

      // Resolve Quote Terms for PDF: use saved on quote, else from dealer's default template
      let termsTitle = (quoteData as { terms_title?: string | null }).terms_title ?? undefined;
      let termsContent = (quoteData as { terms_content?: string | null }).terms_content ?? undefined;
      const effectiveDealerIdForTerms = quoteData.dealer_id ?? dealerInfo?.id ?? null;
      if ((!termsTitle && !termsContent) && effectiveDealerIdForTerms && activeOrganizationId) {
        let templateId = await resolveDefaultTermsTemplateId(activeOrganizationId, effectiveDealerIdForTerms, 'quote');
        if (!templateId) {
          templateId = await resolveDefaultTermsTemplateId(activeOrganizationId, effectiveDealerIdForTerms, 'proposal');
        }
        if (templateId) {
          const tpl = await fetchTermsTemplateById(templateId);
          if (tpl) {
            termsTitle = tpl.title ?? undefined;
            termsContent = tpl.content ?? undefined;
          }
        }
      }

      const pdfLines = quoteLines.map((line: any) => {
        const effective = getEffectiveLinePrices(
          line,
          variant === 'dealer',
          dealerDiscountPctForDisplay
        );
        const n = effective.qty;
        const lineTotal = effective.lineTotal;
        const accessoriesStr =
          line.Accessories && Array.isArray(line.Accessories) && line.Accessories.length > 0
            ? line.Accessories.map((acc: any) => {
                const name = acc.item_name ?? acc.CatalogItems?.item_name ?? acc.name ?? '—';
                return acc.qty > 1 ? `${name} ×${acc.qty}` : name;
              }).join(', ')
            : null;
        const productTypeCode = String(line.product_type ?? '').trim().toLowerCase();
        const isCatalogLine = productTypeCode === 'catalog';
        const isServiceLine = productTypeCode === 'service';
        const isMadeToMeasure = isServiceLine && String((line as any).custom_category ?? '') === 'made_to_measure';
        const mtmTypeName = ((line as any).ProductType?.name && (line as any).ProductType?.code !== 'service')
          ? (line as any).ProductType.name
          : 'Made-to-measure';
        return {
          id: line.id,
          sku: line.sku ?? line.CatalogItems?.sku ?? null,
          catalog_code: line.CatalogItems?.sku ?? null,
          area: line.area,
          position: line.position,
          product_type: isServiceLine ? (isMadeToMeasure ? mtmTypeName : 'Service') : (line.ProductType?.name ?? line.product_type ?? '—'),
          style_code: line.config_snapshot?.style_code ?? line.config_snapshot?.styleCode ?? null,
          product_line: line.config_snapshot?.product_line ?? line.config_snapshot?.productLine ?? null,
          track_only: Boolean(line.config_snapshot?.track_only),
          has_side_channel:
            (typeof line.config_snapshot?.side_channel_item_id === 'string'
              && line.config_snapshot.side_channel_item_id.trim().length > 10
              && String(line.config_snapshot.side_channel_item_id).toUpperCase() !== 'NONE')
            || line.config_snapshot?.side_channel === true,
          has_bottom_channel:
            (typeof line.config_snapshot?.bottom_channel_item_id === 'string'
              && line.config_snapshot.bottom_channel_item_id.trim().length > 10
              && String(line.config_snapshot.bottom_channel_item_id).toUpperCase() !== 'NONE')
            || line.config_snapshot?.bottom_channel === true,
          collection_name: line.collection_name,
          variant_name: line.variant_name,
          drive_type: isServiceLine ? (isMadeToMeasure ? (line.drive_type ?? null) : null) : line.drive_type,
          operating_system_sku_name: isServiceLine ? null : (line.drive_system_label ?? null),
          width_m: line.width_m,
          height_m: line.height_m,
          service_name: isServiceLine ? (line.name ?? null) : null,
          dimensions_source: (isCatalogLine || (isServiceLine && !isMadeToMeasure))
            ? null
            : {
                width_m: line.width_m,
                height_m: line.height_m,
                width_mm: line.config_snapshot?.width_mm,
                height_mm: line.config_snapshot?.height_mm,
                measurements: line.config_snapshot?.measurements,
                panels: line.config_snapshot?.panels,
              },
          qty: n,
          line_total: lineTotal,
          accessories: isServiceLine ? null : accessoriesStr,
          CatalogItems: line.CatalogItems ?? null,
          catalog_name: isCatalogLine ? (line.name ?? line.CatalogItems?.name ?? null) : null,
          catalog_color: isCatalogLine ? (line.CatalogItems?.color ?? null) : null,
        };
      });

      const doc = generateQuotePDF(
        {
          quote_no: quoteData.quote_no || watch('quote_no'),
          customer_id: quoteData.customer_id || watch('customer_id'),
          status: quoteData.status || watch('status'),
          currency: quoteData.currency || watch('currency'),
          notes: quoteData.description ?? quoteData.notes ?? watch('description'),
          terms_title: termsTitle,
          terms_content: termsContent,
          totals: {
            subtotal: totals.subtotal,
            tax_total: totals.tax,
            total: totals.total,
          },
          created_at: quoteData.created_at || new Date().toISOString(),
        },
        selectedCustomer ? { customer_name: selectedCustomer.customer_name } : null,
        selectedContact
          ? { contact_name: selectedContact.contact_name, contact_email: selectedContact.email ?? undefined }
          : null,
        pdfLines,
        organizationName,
        {
          variant,
          clientDiscountPct,
          logoPngBase64,
          logoWidthPx,
          logoHeightPx,
          dealerName,
          dealerNo: dealerNo ?? undefined,
          dealerUser,
          dealerPhone,
          dealerAddress,
          sellerName,
          description: quoteData.description ?? watch('description') ?? quoteData.notes ?? undefined,
          projectName: quoteData.description ?? quoteData.notes ?? watch('description') ?? undefined,
          tax_pct: costSettings?.tax_pct ?? 0.07,
          exempt_tax: (quoteData as { exempt_tax?: boolean })?.exempt_tax ?? watch('exempt_tax') ?? false,
        }
      );

      const suffix = variant === 'dealer' ? 'Dealer' : 'Cliente';
      const fileName = `Quote_${quoteData.quote_no || watch('quote_no')}_${suffix}_${new Date().toISOString().split('T')[0]}.pdf`;
      doc.save(fileName);

      useUIStore.getState().addNotification({
        type: 'success',
        title: 'Success',
        message: 'PDF downloaded successfully',
      });
    } catch (err: any) {
      console.error('Error generating PDF:', err);
      useUIStore.getState().addNotification({
        type: 'error',
        title: 'Error',
        message: err.message || 'Failed to generate PDF',
      });
    }
  };

  // Preview PDF in new tab (same as Proposal)
  const handlePreviewPDF = async (variant: 'dealer' | 'client' = 'dealer') => {
    if (!quoteId || !quoteData) {
      useUIStore.getState().addNotification({
        type: 'error',
        title: 'Error',
        message: 'Quote data is not available. Save the quote and try again.',
      });
      return;
    }
    try {
      const { data: orgData } = await supabase
        .from('Organizations')
        .select('name')
        .eq('id', activeOrganizationId)
        .maybeSingle();
      const organizationName = orgData?.name || 'Arquiproductos';

      const tryLogo = async (path: string): Promise<string | undefined> => {
        try {
          const res = await fetch(path, { cache: 'no-store' });
          if (!res.ok) return undefined;
          const blob = await res.blob();
          return new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(reader.result as string);
            reader.onerror = reject;
            reader.readAsDataURL(blob);
          });
        } catch {
          return undefined;
        }
      };
      let logoPngBase64: string | undefined;
      for (const path of ['/images/Arquiproductos.png', '/images/arquiproductos.png', '/images/Arquiproductos.jpg']) {
        logoPngBase64 = await tryLogo(path);
        if (logoPngBase64) break;
      }
      let logoWidthPx = 100;
      let logoHeightPx = 100;
      if (logoPngBase64) {
        try {
          const dims = await new Promise<{ w: number; h: number }>((resolve) => {
            const img = new Image();
            img.onload = () => resolve({ w: img.naturalWidth, h: img.naturalHeight });
            img.onerror = () => resolve({ w: 100, h: 100 });
            img.src = logoPngBase64!;
          });
          logoWidthPx = dims.w;
          logoHeightPx = dims.h;
        } catch {}
      }

      const sellerName = (quoteLines[0] as { quote_created_by?: string } | undefined)?.quote_created_by;
      let dealerName: string | undefined;
      let dealerNo: string | null = null;
      let dealerUser: string | null = null;
      let dealerPhone: string | null = null;
      let dealerAddress: string | null = null;
      const dealerId = quoteData.dealer_id ?? null;
      if (dealerId) {
        const { data: dealer } = await supabase
          .from('Dealers')
          .select('dealer_name, dealer_no, dealer_phone, street_address_line_1, street_address_line_2, city, state, zip_code, country, primary_contact_id')
          .eq('id', dealerId)
          .maybeSingle();
        if (dealer) {
          dealerName = dealer.dealer_name ?? undefined;
          dealerNo = (dealer as { dealer_no?: string | null }).dealer_no ?? null;
          dealerPhone = dealer.dealer_phone ?? null;
          dealerAddress = [
            dealer.street_address_line_1,
            dealer.street_address_line_2,
            [dealer.city, dealer.state, dealer.zip_code].filter(Boolean).join(', '),
            dealer.country,
          ]
            .filter(Boolean)
            .join('\n') || null;
          if (dealer.primary_contact_id) {
            const { data: pc } = await supabase
              .from('DirectoryContacts')
              .select('contact_name')
              .eq('id', dealer.primary_contact_id)
              .maybeSingle();
            dealerUser = (pc as { contact_name?: string } | null)?.contact_name ?? null;
          }
          if (!dealerUser) dealerUser = sellerName ?? null;
        }
      }
      if (!dealerName) dealerName = organizationName;

      // Resolve Quote Terms for PDF: use saved on quote, else from dealer's default template
      let termsTitle = (quoteData as { terms_title?: string | null }).terms_title ?? undefined;
      let termsContent = (quoteData as { terms_content?: string | null }).terms_content ?? undefined;
      const effectiveDealerIdForTerms = quoteData.dealer_id ?? dealerInfo?.id ?? null;
      if ((!termsTitle && !termsContent) && effectiveDealerIdForTerms && activeOrganizationId) {
        let templateId = await resolveDefaultTermsTemplateId(activeOrganizationId, effectiveDealerIdForTerms, 'quote');
        if (!templateId) {
          templateId = await resolveDefaultTermsTemplateId(activeOrganizationId, effectiveDealerIdForTerms, 'proposal');
        }
        if (templateId) {
          const tpl = await fetchTermsTemplateById(templateId);
          if (tpl) {
            termsTitle = tpl.title ?? undefined;
            termsContent = tpl.content ?? undefined;
          }
        }
      }

      const pdfLines = quoteLines.map((line: any) => {
        const effective = getEffectiveLinePrices(line, true, dealerDiscountPctForDisplay);
        const n = effective.qty;
        const lineTotal = effective.lineTotal;
        const accessoriesStr =
          line.Accessories && Array.isArray(line.Accessories) && line.Accessories.length > 0
            ? line.Accessories.map((acc: any) => {
                const name = acc.item_name ?? acc.CatalogItems?.item_name ?? acc.name ?? '—';
                return acc.qty > 1 ? `${name} ×${acc.qty}` : name;
              }).join(', ')
            : null;
        const productTypeCode = String(line.product_type ?? '').trim().toLowerCase();
        const isCatalogLine = productTypeCode === 'catalog';
        const isServiceLine = productTypeCode === 'service';
        const isMadeToMeasure = isServiceLine && String((line as any).custom_category ?? '') === 'made_to_measure';
        const mtmTypeName = ((line as any).ProductType?.name && (line as any).ProductType?.code !== 'service')
          ? (line as any).ProductType.name
          : 'Made-to-measure';
        return {
          id: line.id,
          sku: line.sku ?? line.CatalogItems?.sku ?? null,
          catalog_code: line.CatalogItems?.sku ?? null,
          area: line.area,
          position: line.position,
          product_type: isServiceLine ? (isMadeToMeasure ? mtmTypeName : 'Service') : (line.ProductType?.name ?? line.product_type ?? '—'),
          style_code: line.config_snapshot?.style_code ?? line.config_snapshot?.styleCode ?? null,
          product_line: line.config_snapshot?.product_line ?? line.config_snapshot?.productLine ?? null,
          track_only: Boolean(line.config_snapshot?.track_only),
          has_side_channel:
            (typeof line.config_snapshot?.side_channel_item_id === 'string'
              && line.config_snapshot.side_channel_item_id.trim().length > 10
              && String(line.config_snapshot.side_channel_item_id).toUpperCase() !== 'NONE')
            || line.config_snapshot?.side_channel === true,
          has_bottom_channel:
            (typeof line.config_snapshot?.bottom_channel_item_id === 'string'
              && line.config_snapshot.bottom_channel_item_id.trim().length > 10
              && String(line.config_snapshot.bottom_channel_item_id).toUpperCase() !== 'NONE')
            || line.config_snapshot?.bottom_channel === true,
          collection_name: line.collection_name,
          variant_name: line.variant_name,
          drive_type: isServiceLine ? (isMadeToMeasure ? (line.drive_type ?? null) : null) : line.drive_type,
          operating_system_sku_name: isServiceLine ? null : (line.drive_system_label ?? null),
          width_m: line.width_m,
          height_m: line.height_m,
          service_name: isServiceLine ? (line.name ?? null) : null,
          dimensions_source: (isCatalogLine || (isServiceLine && !isMadeToMeasure))
            ? null
            : {
                width_m: line.width_m,
                height_m: line.height_m,
                width_mm: line.config_snapshot?.width_mm,
                height_mm: line.config_snapshot?.height_mm,
                measurements: line.config_snapshot?.measurements,
                panels: line.config_snapshot?.panels,
              },
          qty: n,
          line_total: lineTotal,
          accessories: isServiceLine ? null : accessoriesStr,
          CatalogItems: line.CatalogItems ?? null,
          catalog_name: isCatalogLine ? (line.name ?? line.CatalogItems?.name ?? null) : null,
          catalog_color: isCatalogLine ? (line.CatalogItems?.color ?? null) : null,
        };
      });

      const doc = generateQuotePDF(
        {
          quote_no: quoteData.quote_no || watch('quote_no'),
          customer_id: quoteData.customer_id || watch('customer_id'),
          status: quoteData.status || watch('status'),
          currency: quoteData.currency || watch('currency'),
          notes: quoteData.description ?? quoteData.notes ?? watch('description'),
          terms_title: termsTitle,
          terms_content: termsContent,
          totals: { subtotal: totals.subtotal, tax_total: totals.tax, total: totals.total },
          created_at: quoteData.created_at || new Date().toISOString(),
        },
        selectedCustomer ? { customer_name: selectedCustomer.customer_name } : null,
        selectedContact
          ? { contact_name: selectedContact.contact_name, contact_email: selectedContact.email ?? undefined }
          : null,
        pdfLines,
        organizationName,
        {
          variant,
          logoPngBase64,
          logoWidthPx,
          logoHeightPx,
          dealerName,
          dealerNo: dealerNo ?? undefined,
          dealerUser,
          dealerPhone,
          dealerAddress,
          sellerName,
          description: quoteData.description ?? watch('description') ?? quoteData.notes ?? undefined,
          projectName: quoteData.description ?? quoteData.notes ?? watch('description') ?? undefined,
          tax_pct: costSettings?.tax_pct ?? 0.07,
          exempt_tax: (quoteData as { exempt_tax?: boolean })?.exempt_tax ?? watch('exempt_tax') ?? false,
        }
      );

      const blob = doc.output('blob');
      const url = URL.createObjectURL(blob);
      window.open(url, '_blank');
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      useUIStore.getState().addNotification({
        type: 'success',
        title: 'Preview',
        message: 'PDF opened in new tab. You can download from the browser if needed.',
      });
    } catch (err: any) {
      console.error('Error generating PDF preview:', err);
      useUIStore.getState().addNotification({
        type: 'error',
        title: 'Error',
        message: (err as Error)?.message || 'Failed to generate PDF preview',
      });
    }
  };

  const handleMeasurementForm = async () => {
    if (!quoteId || !quoteData) {
      useUIStore.getState().addNotification({ type: 'error', title: 'Error', message: 'Save the quote first.' });
      return;
    }
    try {
      let logoPngBase64: string | undefined;
      let logoWidthPx = 100;
      let logoHeightPx = 100;

      const dealerId = quoteData.dealer_id ?? null;
      let dealerLogoUrl: string | null = null;
      if (dealerId) {
        const { data: dealerData } = await supabase.from('Dealers').select('logo_url').eq('id', dealerId).maybeSingle();
        dealerLogoUrl = (dealerData as { logo_url?: string } | null)?.logo_url?.trim() || null;
      }
      const logoPath = getLogoPathFromUrl(dealerLogoUrl);
      const cleanPath = logoPath ? logoPath.replace(/^\/+/, '') : null;
      const logoUrlToLoad = cleanPath
        ? supabase.storage.from('catalog-images').getPublicUrl(cleanPath).data.publicUrl
        : /^https?:\/\//i.test(dealerLogoUrl ?? '') ? dealerLogoUrl! : null;

      if (logoUrlToLoad) {
        try {
          const res = await fetch(logoUrlToLoad, { mode: 'cors', credentials: 'omit' });
          if (res.ok) {
            const blob = await res.blob();
            if (blob.type.startsWith('image/')) {
              logoPngBase64 = await new Promise<string>((resolve, reject) => {
                const reader = new FileReader();
                reader.onloadend = () => resolve(reader.result as string);
                reader.onerror = reject;
                reader.readAsDataURL(blob);
              });
            }
          }
          if (!logoPngBase64) {
            const fromCanvas = await new Promise<string | null>((resolve) => {
              const img = new Image();
              img.crossOrigin = 'anonymous';
              img.onload = () => {
                try {
                  const c = document.createElement('canvas');
                  c.width = img.naturalWidth; c.height = img.naturalHeight;
                  const ctx = c.getContext('2d');
                  if (ctx) { ctx.drawImage(img, 0, 0); resolve(c.toDataURL('image/png')); }
                  else resolve(null);
                } catch { resolve(null); }
              };
              img.onerror = () => resolve(null);
              img.src = logoUrlToLoad;
            });
            if (fromCanvas) logoPngBase64 = fromCanvas;
          }
          if (logoPngBase64) {
            const dims = await new Promise<{ w: number; h: number } | null>((resolve) => {
              const img2 = new Image();
              img2.onload = () => resolve({ w: img2.naturalWidth, h: img2.naturalHeight });
              img2.onerror = () => resolve(null);
              img2.src = logoPngBase64!;
            });
            if (dims) { logoWidthPx = dims.w; logoHeightPx = dims.h; }
          }
        } catch { /* logo unavailable — PDF will render without it */ }
      }

      let dealerName: string | undefined;
      if (dealerId) {
        const { data: dealer } = await supabase.from('Dealers').select('dealer_name').eq('id', dealerId).maybeSingle();
        dealerName = dealer?.dealer_name ?? undefined;
      }

      const projectAddr = (quoteData as any).project_address?.trim() || watch('project_address')?.trim() || null;
      const customerAddr = selectedCustomer
        ? [
            (selectedCustomer as any).street_address_line_1,
            (selectedCustomer as any).street_address_line_2,
            [(selectedCustomer as any).city, (selectedCustomer as any).state, (selectedCustomer as any).zip_code].filter(Boolean).join(', '),
            (selectedCustomer as any).country,
          ].filter(Boolean).join(', ') || null
        : null;
      const address = projectAddr || customerAddr;

      const formLines: MeasurementFormLine[] = quoteLines.map((line: any) => {
        const snap = line.config_snapshot;
        const isCatalogLine = String(line.product_type ?? '').trim().toLowerCase() === 'catalog';
        const catalogColor = isCatalogLine ? (line.catalog_color ?? null) : null;
        // Catalog (and any line without collection/variant) shows its item name so the row isn't blank.
        const description =
          isCatalogLine && line.name
            ? (catalogColor ? `${line.name} — ${catalogColor}` : line.name)
            : (!line.collection_name && !line.variant_name ? (line.name ?? undefined) : undefined);
        return {
          area: line.area,
          position: line.position,
          product_type: line.ProductType?.name ?? line.product_type ?? '—',
          collection_name: line.collection_name,
          variant_name: line.variant_name,
          description,
          qty: Number(line.quantity) || 1,
          width_m: line.width_m,
          height_m: line.height_m,
          dimensions_source: {
            width_m: line.width_m,
            height_m: line.height_m,
            width_mm: snap?.width_mm,
            height_mm: snap?.height_mm,
            measurements: snap?.measurements,
            panels: snap?.panels,
          },
          drive_type: line.drive_type ?? snap?.drive_type ?? null,
          drive_side: snap?.drive_side ?? snap?.driveSide ?? null,
          opening_direction: snap?.opening_direction ?? snap?.openingDirection ?? null,
          installation_type: line.installation_type ?? snap?.installationType ?? snap?.installation_type ?? null,
          installation_location: line.installation_location ?? snap?.installationLocation ?? snap?.installation_location ?? null,
        };
      });

      const doc = generateMeasurementFormPDF(formLines, {
        quote_no: quoteData.quote_no || watch('quote_no'),
        customer_name: selectedCustomer?.customer_name ?? null,
        contact_name: selectedContact?.contact_name ?? null,
        address,
        project_description: quoteData.description ?? watch('description') ?? null,
        created_at: quoteData.created_at || new Date().toISOString(),
        logoPngBase64,
        logoWidthPx,
        logoHeightPx,
        dealerName,
      });

      const blob = doc.output('blob');
      const url = URL.createObjectURL(blob);
      window.open(url, '_blank');
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (err: any) {
      console.error('Error generating measurement form:', err);
      useUIStore.getState().addNotification({ type: 'error', title: 'Error', message: err.message || 'Failed to generate measurement form' });
    }
  };

  const handleDeliveryForm = async () => {
    if (!quoteId || !quoteData) {
      useUIStore.getState().addNotification({ type: 'error', title: 'Error', message: 'Save the quote first.' });
      return;
    }
    try {
      let logoPngBase64: string | undefined;
      let logoWidthPx = 100;
      let logoHeightPx = 100;

      const dealerId = quoteData.dealer_id ?? null;
      let dealerLogoUrl: string | null = null;
      let dealerName: string | undefined;
      if (dealerId) {
        const { data: dealerData } = await supabase.from('Dealers').select('logo_url, dealer_name').eq('id', dealerId).maybeSingle();
        dealerLogoUrl = (dealerData as { logo_url?: string } | null)?.logo_url?.trim() || null;
        dealerName = (dealerData as { dealer_name?: string } | null)?.dealer_name ?? undefined;
      }
      const logoPath = getLogoPathFromUrl(dealerLogoUrl);
      const cleanPath = logoPath ? logoPath.replace(/^\/+/, '') : null;
      const logoUrlToLoad = cleanPath
        ? supabase.storage.from('catalog-images').getPublicUrl(cleanPath).data.publicUrl
        : /^https?:\/\//i.test(dealerLogoUrl ?? '') ? dealerLogoUrl! : null;

      if (logoUrlToLoad) {
        try {
          const res = await fetch(logoUrlToLoad, { mode: 'cors', credentials: 'omit' });
          if (res.ok) {
            const blob = await res.blob();
            if (blob.type.startsWith('image/')) {
              logoPngBase64 = await new Promise<string>((resolve, reject) => {
                const reader = new FileReader();
                reader.onloadend = () => resolve(reader.result as string);
                reader.onerror = reject;
                reader.readAsDataURL(blob);
              });
            }
          }
          if (logoPngBase64) {
            const dims = await new Promise<{ w: number; h: number } | null>((resolve) => {
              const img2 = new Image();
              img2.onload = () => resolve({ w: img2.naturalWidth, h: img2.naturalHeight });
              img2.onerror = () => resolve(null);
              img2.src = logoPngBase64!;
            });
            if (dims) { logoWidthPx = dims.w; logoHeightPx = dims.h; }
          }
        } catch { /* logo unavailable */ }
      }

      const projectAddr = (quoteData as any).project_address?.trim() || watch('project_address')?.trim() || null;
      const customerAddr = selectedCustomer
        ? [
            (selectedCustomer as any).street_address_line_1,
            (selectedCustomer as any).street_address_line_2,
            [(selectedCustomer as any).city, (selectedCustomer as any).state, (selectedCustomer as any).zip_code].filter(Boolean).join(', '),
            (selectedCustomer as any).country,
          ].filter(Boolean).join(', ') || null
        : null;

      const formLines = quoteLines.map((line: any) => toDeliveryFormLine({
        area: line.area,
        position: line.position,
        product_type: line.product_type,
        product_type_name: line.ProductType?.name ?? null,
        collection_name: line.collection_name,
        variant_name: line.variant_name,
        name: line.name,
        catalog_color: line.catalog_color,
        quantity: line.quantity,
      }));

      const doc = generateDeliveryFormPDF(formLines, {
        document_no: quoteData.quote_no || watch('quote_no'),
        customer_name: selectedCustomer?.customer_name ?? null,
        contact_name: selectedContact?.contact_name ?? null,
        address: projectAddr || customerAddr,
        dealerName,
        date: new Date().toISOString(),
        logoPngBase64,
        logoWidthPx,
        logoHeightPx,
      });

      const blob = doc.output('blob');
      const url = URL.createObjectURL(blob);
      window.open(url, '_blank');
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (err: any) {
      console.error('Error generating delivery form:', err);
      useUIStore.getState().addNotification({ type: 'error', title: 'Error', message: err.message || 'Failed to generate delivery form' });
    }
  };

  // Handle form submit
  const onSubmit = async (
    data: QuoteFormValues,
    shouldNavigate: boolean = false,
  ) => {
    if (!activeOrganizationId) {
      useUIStore.getState().addNotification({
        type: 'error',
        title: 'Error',
        message: 'No organization selected',
      });
      return;
    }

    const effectiveDealerId = !quoteId && userType === 'internal'
      ? (filterDealerId ?? null)
      : (quoteData?.dealer_id ?? dealerInfo?.id ?? selectedCustomerDealerId ?? filterDealerId ?? null);
    if (!quoteId && userType === 'internal' && !effectiveDealerId) {
      useUIStore.getState().addNotification({
        type: 'error',
        title: 'Dealer required',
        message: 'Select a dealer before creating a quote.',
      });
      return;
    }

    setIsSaving(true);
    setSaveError(null);

    try {
      // id, organization_id, quote_no, status, tracking_status, customer_id, contact_id,
      // created_by_user_id, deleted, created_at, updated_at, dealer_id, currency, ...
      const nextStatus = data.status || 'draft';
      const quoteDataPayload: any = {
        quote_no: data.quote_no,
        customer_id: data.customer_id || null,
        contact_id: selectedContactId || null,
        status: nextStatus,
        tracking_status: nextStatus === 'approved' ? 'pending_confirmation' : null,
        organization_id: activeOrganizationId,
        dealer_id: effectiveDealerId,
        description: data.description?.trim() || null,
        project_address: data.project_address?.trim() || null,
        notes: data.notes?.trim() || null,
        po_number: data.po_number?.trim() || null,
        exempt_tax: data.exempt_tax ?? false,
      };

      if (quoteId) {
        await updateQuote(quoteId, quoteDataPayload);

        useUIStore.getState().addNotification({
          type: 'success',
          title: 'Success',
          message: 'Quote updated successfully',
        });
        
          // Only navigate if shouldNavigate is true
          if (shouldNavigate) {
            router.navigate('/sales/quotes');
          }
      } else {
        // Create new quote with duplicate-number retry guard.
        const createWithUniqueQuoteNo = async () => {
          let payload = { ...quoteDataPayload };
          for (let attempt = 0; attempt < 3; attempt += 1) {
            try {
              return await createQuote(payload);
            } catch (e: any) {
              const msg = String(e?.message ?? '');
              const isQuoteNoDuplicate =
                msg.toLowerCase().includes('quote number') &&
                msg.toLowerCase().includes('already exists');
              if (!isQuoteNoDuplicate || !activeOrganizationId) throw e;
              const { generateNextQuoteNumber } = await import('../../lib/sequential-numbers');
              const nextNo = await generateNextQuoteNumber(activeOrganizationId, effectiveDealerId);
              setValue('quote_no', nextNo, { shouldValidate: true });
              payload = { ...payload, quote_no: nextNo };
            }
          }
          throw new Error('Could not generate a unique quote number. Please try again.');
        };

        const created = await createWithUniqueQuoteNo();
        if (created?.id) {
          // Update quoteId state so form knows it's now in edit mode
          liveQuoteIdRef.current = created.id;
          setQuoteId(created.id);
          setQuoteData(created);
          
          if (created.dealer_id && !dealerInfo) {
            const { data: dealer } = await supabase
              .from('Dealers')
              .select('id, dealer_name, dealer_no, dealer_tier_id')
              .eq('id', created.dealer_id)
              .eq('organization_id', activeOrganizationId)
              .eq('deleted', false)
              .maybeSingle();

            if (dealer) {
              setDealerInfo({
                id: dealer.id,
                name: dealer.dealer_name || 'Unknown Dealer',
                number: dealer.dealer_no || null,
                dealer_tier_id: dealer.dealer_tier_id ?? null,
              });
            }
          }
          
          useUIStore.getState().addNotification({
            type: 'success',
            title: 'Success',
            message: 'Quote created successfully',
          });
          
          if (shouldNavigate) {
            router.navigate('/sales/quotes');
          } else {
            window.history.replaceState(null, '', `/sales/quotes/${created.id}/edit`);
          }
        }
      }
      // Persist any pending custom/service line drafts
      if (draftServiceLines.length > 0) {
        await saveCustomLines();
      }
    } catch (err: any) {
      // Format error message to avoid [circular] reference
      const errorMessage = err?.message || err?.error_description || err?.hint || 'Failed to save quote';
      const errorDetails = err?.code ? ` (${err.code})` : '';
      console.error('Error saving quote:', errorMessage + errorDetails, err);
      setSaveError(errorMessage + errorDetails);
      useUIStore.getState().addNotification({
        type: 'error',
        title: 'Error',
        message: errorMessage + errorDetails,
      });
    } finally {
      setIsSaving(false);
    }
  };

  // Wrapper for Save and Close button
  const handleSaveAndClose = async (data: QuoteFormValues) => {
    await onSubmit(data, true); // Pass true to navigate after saving
  };

  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [printDropdownOpen, setPrintDropdownOpen] = useState(false);
  const printDropdownRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!printDropdownOpen) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (printDropdownRef.current && !printDropdownRef.current.contains(e.target as Node)) {
        setPrintDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [printDropdownOpen]);

  const handleDeleteDraftQuote = async () => {
    if (!quoteId || !activeOrganizationId) return;
    setIsDeleting(true);
    try {
      const { error } = await supabase.rpc('soft_delete_quotes', { p_quote_ids: [quoteId] });
      if (error) throw error;
      useUIStore.getState().addNotification({ type: 'success', title: 'Deleted', message: 'Quote deleted successfully.' });
      router.navigate('/sales/quotes');
    } catch (err: any) {
      useUIStore.getState().addNotification({ type: 'error', title: 'Error', message: err?.message || 'Could not delete the quote.' });
    } finally {
      setIsDeleting(false);
      setDeleteConfirmOpen(false);
    }
  };
  const handleCloseApproveConfirm = () => {
    if (isSaving || isUpdating) return;
    setApproveConfirmOpen(false);
  };
  const handleConfirmApprove = async () => {
    setApproveConfirmOpen(false);
    if (!quoteId || !activeOrganizationId) return;
    setIsSaving(true);
    try {
      const formData = getValues();
      const effectiveDealerId = dealerInfo?.id ?? selectedCustomerDealerId ?? quoteData?.dealer_id ?? filterDealerId ?? null;
      const safePayload: any = {
        quote_no: formData.quote_no,
        customer_id: formData.customer_id || null,
        contact_id: selectedContactId || null,
        organization_id: activeOrganizationId,
        dealer_id: effectiveDealerId,
        description: formData.description?.trim() || null,
        project_address: formData.project_address?.trim() || null,
        notes: formData.notes?.trim() || null,
        po_number: formData.po_number?.trim() || null,
        exempt_tax: formData.exempt_tax ?? false,
      };
      await updateQuote(quoteId, safePayload);
      await approveQuote(quoteId, activeOrganizationId);
      useUIStore.getState().addNotification({ type: 'success', title: 'Order Created', message: 'Quote approved and Sales Order created.' });
      router.navigate('/sales/quotes');
    } catch (err: any) {
      useUIStore.getState().addNotification({ type: 'error', title: 'Error', message: err?.message || 'Failed to create order' });
    } finally {
      setIsSaving(false);
    }
  };

  const [cancelConfirmOpen, setCancelConfirmOpen] = useState(false);
  const handleCancelQuote = async () => {
    if (!quoteId) return;
    setIsSaving(true);
    try {
      await updateQuote(quoteId, { status: 'canceled' });
      useUIStore.getState().addNotification({ type: 'success', title: 'Cancelled', message: 'Quote has been cancelled.' });
      setCancelConfirmOpen(false);
      router.navigate('/sales/quotes');
    } catch (err: any) {
      useUIStore.getState().addNotification({ type: 'error', title: 'Error', message: err?.message || 'Failed to cancel quote' });
    } finally {
      setIsSaving(false);
    }
  };

  // Get selected contact (selectedCustomer already defined above for contacts loading)
  const selectedContact = contacts.find(c => c.id === selectedContactId);
  const rawPersistedStatus = normalizeStatus((quoteData as any)?.status);
  const hasSalesOrder = Boolean((quoteData as any)?._has_sales_order);
  const persistedStatus = rawPersistedStatus === 'approved'
    ? (hasSalesOrder ? 'ordered' : 'approved')
    : rawPersistedStatus;
  const isStatusLocked = Boolean(quoteId && rawPersistedStatus === 'approved');
  const isOrdered = persistedStatus === 'ordered';
  const formStatus = normalizeStatus(watch('status'));
  const actionsQuoteStatus = isOrdered
    ? 'ordered'
    : (isStatusLocked ? persistedStatus : (formStatus || persistedStatus || 'draft'));

  return (
    <div className="py-6 px-6 min-w-0 max-w-full">
      {/* Header */}
      <div className="flex items-center justify-between mb-6 pb-4 border-b border-gray-200">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => navigateBackContextual(router, {
              queryReturnTo: getReturnToFromCurrentQuery(),
              fallback: '/sales/quotes',
            })}
            className="p-1.5 rounded-md hover:bg-gray-100 transition-colors text-gray-500 hover:text-gray-700"
            title="Back"
          >
            <ArrowLeft className="w-5 h-5" />
          </button>
          <div>
            <h1 className="text-xl font-semibold text-foreground mb-1">
              {quoteId ? 'Edit Quote' : 'New Quote'}
            </h1>
            <p className="text-xs" style={{ color: 'var(--gray-500)' }}>
              {quoteId ? 'Edit quote information' : 'Create a new quote'}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-3">
          {quoteId && (
            <button
              type="button"
              onClick={() => router.navigate(withReturnTo(`/sales/quotes/${quoteId}`))}
              className="inline-flex items-center justify-center p-1.5 rounded border border-gray-300 bg-white text-gray-700 transition-colors hover:bg-gray-50"
              title="View Quote Detail"
              aria-label="View Quote Detail"
            >
              <Eye className="w-4 h-4 shrink-0 text-gray-600" />
            </button>
          )}
          {quoteId && (
            <div className="relative" ref={printDropdownRef}>
              <button
                type="button"
                onClick={() => setPrintDropdownOpen((v) => !v)}
                className="flex items-center gap-1.5 px-2.5 py-1.5 rounded border border-gray-300 bg-white text-gray-700 transition-colors hover:bg-gray-50"
                title="Print"
                aria-expanded={printDropdownOpen}
                aria-haspopup="true"
              >
                <Printer className="w-4 h-4 shrink-0 text-gray-600" />
                <ChevronDown className="w-4 h-4 shrink-0 text-gray-500" />
              </button>
              {printDropdownOpen && (
                <div
                  className="absolute right-0 top-full mt-1 z-50 min-w-[180px] rounded-lg border border-gray-200 bg-white py-1 shadow-lg"
                  role="menu"
                >
                  <button
                    type="button"
                    role="menuitem"
                    className="w-full px-3 py-2 text-left text-sm text-gray-700 hover:bg-gray-50 flex items-center gap-2"
                    onClick={() => {
                      handlePreviewPDF('dealer');
                      setPrintDropdownOpen(false);
                    }}
                  >
                    <Eye className="w-4 h-4 shrink-0 text-gray-500" />
                    PDF Dealer
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="w-full px-3 py-2 text-left text-sm text-gray-700 hover:bg-gray-50 flex items-center gap-2"
                    onClick={() => {
                      handleMeasurementForm();
                      setPrintDropdownOpen(false);
                    }}
                  >
                    <Ruler className="w-4 h-4 shrink-0 text-gray-500" />
                    Measurement Form
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="w-full px-3 py-2 text-left text-sm text-gray-700 hover:bg-gray-50 flex items-center gap-2"
                    onClick={() => {
                      handleDeliveryForm();
                      setPrintDropdownOpen(false);
                    }}
                  >
                    <ClipboardCheck className="w-4 h-4 shrink-0 text-gray-500" />
                    Delivery Form
                  </button>
                  {quoteId && persistedStatus === 'draft' && (
                    <button
                      type="button"
                      role="menuitem"
                      className="w-full px-3 py-2 text-left text-sm text-red-600 hover:bg-red-50 flex items-center gap-2"
                      onClick={() => {
                        setPrintDropdownOpen(false);
                        setCancelConfirmOpen(true);
                      }}
                    >
                      <Ban className="w-4 h-4 shrink-0" />
                      Cancel Quote
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
          <button
            type="button"
            onClick={handleSubmit((data) => onSubmit(data, false))}
            disabled={isSaving || isCreating || isUpdating || missingRequiredDealerForCreate}
            className="btn-save px-3 py-1.5 rounded text-white transition-colors text-sm hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {isSaving || isCreating || isUpdating ? 'Saving...' : 'Save'}
          </button>
          <button
            type="button"
            onClick={handleSubmit(handleSaveAndClose)}
            disabled={isSaving || isCreating || isUpdating || missingRequiredDealerForCreate}
            className="btn-save-close px-3 py-1.5 rounded text-white transition-colors text-sm hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {isSaving || isCreating || isUpdating ? 'Saving...' : 'Save and Close'}
          </button>
        </div>
      </div>

      {saveError && (
        <div className="mb-4 p-3 bg-red-50 border border-red-200 rounded text-red-700 text-sm">
          {saveError}
        </div>
      )}

      {/* Quote Form — two-card layout: Customer left, Dealer/Quote right */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 mb-6">
        {/* LEFT CARD: Customer Info */}
        <div className="rounded-lg border border-gray-200 bg-white p-6 shadow-sm">
          <h3 className="text-sm font-semibold text-gray-900 mb-3">Customer Info</h3>
          <div className="space-y-3">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div>
                <Label htmlFor="customer_id">Customer (optional)</Label>
                <SelectShadcn
                  value={watch('customer_id') || 'none'}
                  onValueChange={(value) => {
                    setValue('customer_id', value === 'none' ? '' : value);
                    setSelectedContactId('');
                  }}
                >
                  <SelectTrigger>
                    <SelectValue placeholder="Select customer (optional)" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">None</SelectItem>
                    {customers.map((customer) => (
                      <SelectItem key={customer.id} value={customer.id}>
                        {customer.customer_name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </SelectShadcn>
                {errors.customer_id && (
                  <p className="text-red-600 text-xs mt-1">{errors.customer_id.message}</p>
                )}
              </div>
              <div>
                <Label htmlFor="contact_id">Contact (optional)</Label>
                <SelectShadcn
                  value={selectedContactId || 'none'}
                  onValueChange={(value) => setSelectedContactId(value === 'none' ? '' : value)}
                  disabled={!effectiveCustomerIdForContacts}
                >
                  <SelectTrigger>
                    <SelectValue placeholder="Select contact (optional)" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">None</SelectItem>
                    {contacts.map((contact) => (
                      <SelectItem key={contact.id} value={contact.id}>
                        {contact.contact_name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </SelectShadcn>
              </div>
            </div>

            <div>
              <Label htmlFor="description">Description</Label>
              <textarea
                id="description"
                {...register('description')}
                rows={1}
                className="w-full h-9 min-h-9 resize-none px-2.5 py-1.5 border border-gray-200 rounded text-sm focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary/50"
                placeholder="Quote description or comments..."
              />
            </div>

            <div>
              <Label htmlFor="project_address">Project Address</Label>
              <textarea
                id="project_address"
                {...register('project_address')}
                rows={1}
                className="w-full h-9 min-h-9 resize-none px-2.5 py-1.5 border border-gray-200 rounded text-sm focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary/50"
                placeholder="Address where the project will be installed..."
              />
            </div>

            <div>
              <Label htmlFor="notes">Notas</Label>
              <textarea
                id="notes"
                {...register('notes')}
                className="w-full min-h-[6rem] px-3 py-2 border border-gray-200 rounded text-sm focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary/50 resize-y"
                placeholder="Additional notes..."
              />
            </div>
          </div>
        </div>

        {/* RIGHT CARD: Dealer / Quote Info + Summary */}
        <div className="rounded-lg border border-gray-200 bg-white p-6 shadow-sm flex flex-col justify-end">
          <div className="space-y-3">
            {userType === 'internal' && !quoteId && (
              <div>
                <Label htmlFor="quote-dealer">Dealer *</Label>
                <SelectShadcn
                  value={filterDealerId || 'none'}
                  onValueChange={(value) => setActiveDealerId(value === 'none' ? null : value)}
                >
                  <SelectTrigger id="quote-dealer">
                    <SelectValue placeholder="Select a dealer" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">Select a dealer</SelectItem>
                    {dealers.map((dealer) => (
                      <SelectItem key={dealer.id} value={dealer.id}>
                        {dealer.dealer_name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </SelectShadcn>
                {missingRequiredDealerForCreate && (
                  <p className="text-amber-700 text-xs mt-1">
                    Choose the dealer this quote belongs to. It is not assigned automatically.
                  </p>
                )}
              </div>
            )}
            {dealerInfo && (
              <div className="flex items-center justify-between gap-4 pb-2">
                <div className="flex items-center gap-2 text-sm">
                  <span className="text-gray-500">Dealer:</span>
                  <span className="font-semibold text-gray-900">{dealerInfo.name}</span>
                  {dealerInfo.number && (
                    <>
                      <span className="text-gray-400" aria-hidden>|</span>
                      <span className="text-gray-500">Dealer No:</span>
                      <span className="font-semibold text-gray-900">{dealerInfo.number}</span>
                    </>
                  )}
                </div>
                {quoteId && (
                  <div className="flex-shrink-0">
                    <QuoteActionsDropdown quoteId={quoteId} quoteLineCount={quoteLines.length} quoteStatus={actionsQuoteStatus} onCreateOrder={() => setApproveConfirmOpen(true)} />
                  </div>
                )}
              </div>
            )}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div>
                <Label htmlFor="quote_no">Quote Number *</Label>
                <Input
                  id="quote_no"
                  {...register('quote_no')}
                  error={errors.quote_no?.message}
                />
              </div>
              <div>
                <Label htmlFor="po_number">PO</Label>
                <Input
                  id="po_number"
                  {...register('po_number')}
                  placeholder="Dealer PO / order number (optional)"
                />
              </div>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div>
                <Label htmlFor="status">Status *</Label>
                <SelectShadcn
                  value={isOrdered ? 'ordered' : (watch('status') || 'draft')}
                  disabled={isStatusLocked}
                  onValueChange={(value) => {
                    if (isStatusLocked) return;
                    setValue('status', value as 'draft' | 'approved' | 'canceled');
                  }}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {isOrdered ? (
                      <SelectItem value="ordered">Ordered</SelectItem>
                    ) : rawPersistedStatus === 'approved' ? (
                      <SelectItem value="approved">Approved</SelectItem>
                    ) : (
                      <>
                        <SelectItem value="draft">Draft</SelectItem>
                        <SelectItem value="approved">Approved</SelectItem>
                      </>
                    )}
                  </SelectContent>
                </SelectShadcn>
              </div>
              <div>
                <Label htmlFor="currency">Currency *</Label>
                <SelectShadcn
                  value={watch('currency') || 'USD'}
                  onValueChange={(value) => setValue('currency', value)}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {CURRENCY_OPTIONS.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </SelectShadcn>
              </div>
            </div>
          </div>

          <div className="border-t border-gray-200 mt-5 pt-4">
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-sm font-semibold text-gray-900">Summary</h3>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  {...register('exempt_tax')}
                  className="rounded border-gray-300"
                />
                <span className="text-xs text-gray-600">Exempt Tax</span>
              </label>
            </div>
            <div className="space-y-2">
              <div className="flex justify-between py-1 text-sm">
                <span className="text-gray-600">Subtotal</span>
                <span className="tabular-nums">{formatCurrency(totals.subtotal, watch('currency'))}</span>
              </div>
              {!exemptTax && (
                <div className="flex justify-between py-1 text-sm">
                  <span className="text-gray-600">Tax{taxPct > 0 ? ` (${Math.round(taxPct * 100)}%)` : ''}</span>
                  <span className="tabular-nums">{formatCurrency(totals.tax, watch('currency'))}</span>
                </div>
              )}
              <div className="flex justify-between py-2 mt-2 border-t border-gray-200 font-semibold">
                <span>Total</span>
                <span className="tabular-nums">{formatCurrency(totals.total, watch('currency'))}</span>
              </div>
              {quoteLines.length > 0 && (quoteLines[0] as { quote_created_by?: string })?.quote_created_by && (
                <div className="text-xs text-gray-500 pt-1 border-t border-gray-100">
                  Created by: {(quoteLines[0] as { quote_created_by?: string }).quote_created_by}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Quote Lines Section — visible without a saved quote so a Custom Line (or CP) can be
          the FIRST line; the quote is created on demand when the line is committed. */}
      {(quoteId || (!isOrdered && canManageOrgQuoteTools)) && (
        <div className="bg-white border border-gray-200 rounded-lg overflow-hidden mb-4 min-w-0">
          <div className="py-4 px-6 border-b border-gray-200">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-xl font-semibold text-gray-900">Quote Lines</h2>
                <p className="text-sm text-gray-500 mt-1">{quoteLines.length} {quoteLines.length === 1 ? 'line' : 'lines'}</p>
              </div>
              <div className="flex items-center gap-2">
                {!isOrdered && canManageGlobalDiscount && (
                <button
                  type="button"
                  onClick={() => {
                    const summary = summarizeGlobalDiscount(quoteLines);
                    if (summary.uniformPct != null) {
                      setGlobalCommercialDiscountPct(String(summary.uniformPct));
                      setGlobalCommercialReason(summary.reason);
                      setGlobalCommercialNote(summary.note);
                    }
                    setGlobalCommercialOpen(true);
                  }}
                  className="px-3 py-2 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors text-sm font-medium"
                >
                  Global Discount
                </button>
                )}
                {!isOrdered && (
                <>
                {canManageOrgQuoteTools && (
                <button
                  type="button"
                  onClick={addCustomLine}
                  className="flex items-center gap-2 px-4 py-2 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors text-sm font-medium"
                >
                  <Plus className="w-4 h-4" />
                  Custom Item
                </button>
                )}
                <button
                  type="button"
                  onClick={async () => {
                    // Create the quote on demand so a Configured Product can be the first line too.
                    const qid = await ensureQuoteExists();
                    if (!qid) return;
                    setEditingLineId(null);
                    setInitialLineConfig(undefined);
                    setShowConfigurator(true);
                  }}
                  className="flex items-center gap-2 px-4 py-2 bg-primary text-white rounded-lg hover:bg-primary/90 transition-colors text-sm font-medium"
                >
                  <Plus className="w-4 h-4" />
                  Add Line
                </button>
                </>
                )}
              </div>
            </div>
          </div>

          {loadingLines ? (
            <div className="p-6 text-center text-gray-500">Loading lines...</div>
          ) : errorLines ? (
            <div className="p-6 text-center">
              <p className="text-red-600 mb-2">Error loading lines.</p>
              <p className="text-sm text-gray-500 mb-3">{errorLines}</p>
              <button type="button" onClick={() => refetchLines()} className="text-sm font-medium text-primary hover:underline">
                Retry
              </button>
            </div>
          ) : quoteLines.length === 0 && draftServiceLines.length === 0 ? (
            <div className="p-6 text-center text-gray-500">No lines added yet. Click "Add Line" to get started.</div>
          ) : (
            <div className="table-fit-wrapper quote-lines-table-wrapper overflow-x-auto">
              <table className="table-fit w-full quote-lines-table min-w-[1260px]" style={{ tableLayout: 'fixed' }}>
                <thead className="bg-gray-50 border-b-2 border-gray-300">
                  <tr>
                    <th className="text-left py-3 px-2 font-medium text-gray-700 text-xs whitespace-nowrap" style={{ width: '32px' }} title="Drag to reorder"> </th>
                    <th className="text-center py-3 px-1 font-medium text-gray-700 text-xs whitespace-nowrap" style={{ width: '28px' }}>#</th>
                    <th className="text-left py-3 px-2 font-medium text-gray-700 text-xs whitespace-nowrap" style={{ width: '8%' }}>Area</th>
                    <th className="text-left py-3 px-2 font-medium text-gray-700 text-xs whitespace-nowrap" style={{ width: '10%' }}>Position</th>
                    <th className="text-center py-3 pl-4 pr-2 font-medium text-gray-700 text-xs whitespace-nowrap" style={{ width: '9%' }}>Product type</th>
                    <th className="text-center py-3 px-2 font-medium text-gray-700 text-xs" style={{ width: '11%' }}>Description</th>
                    <th className="text-center py-3 px-2 font-medium text-gray-700 text-xs whitespace-nowrap" style={{ width: '11%' }}>System Drive</th>
                    <th className="text-center py-3 px-2 font-medium text-gray-700 text-xs whitespace-nowrap" style={{ width: '10%' }}>Measurements</th>
                    <th className="text-right py-3 pl-2 pr-3 font-medium text-gray-700 text-xs whitespace-nowrap" style={{ width: '36px' }}>Qty</th>
                    <th className="text-right py-3 pl-2 pr-2 font-medium text-gray-700 text-xs whitespace-nowrap" style={{ width: '92px' }}>{useDealerPrice ? 'Dealer price' : 'MSRP'}</th>
                    <th className="text-right py-3 pl-2 pr-4 font-medium text-gray-700 text-xs whitespace-nowrap" style={{ width: '96px' }}>Total</th>
                    <th className="text-right py-3 pl-3 pr-3 font-medium text-gray-700 text-xs whitespace-nowrap" style={{ width: '140px' }}>Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-200">
                  {quoteLines.map((line: any, index: number) => {
                    // Hide rows currently being edited inline (shown as editable draft below)
                    if (draftServiceLines.some((d) => d.id === line.id)) return null;
                    // Extract data from line
                    const area = line.area ?? null;
                    const position = line.position ?? null;

                    const isCatalogLine = line.product_type === 'catalog';
                    const isFilmLine = line.product_type === 'window_film';
                    const isServiceLine = line.product_type === 'service';
                    const isDrapery =
                      !isCatalogLine &&
                      !isFilmLine &&
                      !isServiceLine &&
                      String(line.product_type || '').trim().toLowerCase() === 'drapery';
                    const isDraperyTrackOnly =
                      isDrapery && Boolean(line.config_snapshot?.track_only);
                    const draperyStyleLabel = isDrapery
                      ? formatDraperyStyleLabel({
                          productLine:
                            line.config_snapshot?.product_line ??
                            line.config_snapshot?.productLine ??
                            null,
                          styleCode:
                            line.config_snapshot?.style_code ??
                            line.config_snapshot?.styleCode ??
                            null,
                        })
                      : '';
                    const productTypeName = isCatalogLine
                      ? (line.CatalogItems?.item_role
                          ? String(line.CatalogItems.item_role).replace(/_/g, ' ').replace(/\b\w/g, (c: string) => c.toUpperCase())
                          : 'Catalog')
                      : isFilmLine ? 'Window Film'
                      : isServiceLine ? (
                          (line as any).custom_category === MADE_TO_MEASURE_CATEGORY
                            ? (((line as any).ProductType?.name && (line as any).ProductType?.code !== 'service')
                                ? (line as any).ProductType.name
                                : 'Made-to-measure')
                            : customCategoryLabel((line as any).custom_category)
                        )
                      : isDraperyTrackOnly
                        ? 'Drapery Track'
                        : (line.ProductType?.name || line.product_type || 'N/A');
                    const collectionDisplay = isServiceLine
                      ? (line.name?.trim() || '—')
                      : (isCatalogLine || isFilmLine)
                      ? (() => {
                          const itemName = line.CatalogItems?.name || line.name || '';
                          const itemSku = line.CatalogItems?.sku || line.sku || '';
                          const itemColor = isCatalogLine ? (line.CatalogItems?.color || '') : '';
                          const head = itemColor && itemName ? `${itemName} — ${itemColor}` : itemName;
                          if (head && itemSku && head !== itemSku) return `${head} (${itemSku})`;
                          return head || itemSku || '—';
                        })()
                      : isDraperyTrackOnly
                        ? (draperyStyleLabel ? `Style: ${draperyStyleLabel}` : 'Style: —')
                      : (() => {
                          const systemMfr = (line.config_snapshot as any)?.manufacturer ?? null;
                          const fabricDesc = line.collection_name && line.variant_name
                            ? `${line.collection_name} - ${line.variant_name}`
                            : line.collection_name || line.variant_name || 'N/A';
                          return systemMfr ? `${systemMfr} | ${fabricDesc}` : fabricDesc;
                        })();
                    const driveType = line.drive_type;
                    const driveLabel = line.drive_system_label
                      ? line.drive_system_label
                      : (driveType === 'motor' || driveType === 'motorized'
                          ? 'Motorized'
                          : driveType === 'manual'
                            ? 'Manual'
                            : 'N/A');
                    const catalogMfr = (isCatalogLine || isFilmLine)
                      ? ((line.CatalogItems?.Manufacturers as any)?.name || line.CatalogItems?.manufacturer || null)
                      : null;
                    const serviceDriveLabel = (line.drive_type === 'motor' || line.drive_type === 'motorized')
                      ? 'Motorized'
                      : line.drive_type === 'manual' ? 'Manual' : '—';
                    const driveDisplay = isServiceLine ? serviceDriveLabel : (isCatalogLine || isFilmLine) ? (catalogMfr || '—') : driveLabel;
                    const snap = line.config_snapshot ?? {};
                    const isRealItemId = (value: unknown): boolean =>
                      typeof value === 'string' && value.trim().length > 10 && value.toUpperCase() !== 'NONE';
                    const hasSideChannel = !isCatalogLine && !isFilmLine
                      ? (isRealItemId(snap.side_channel_item_id) || snap.side_channel === true)
                      : null;
                    const hasBottomChannel = !isCatalogLine && !isFilmLine
                      ? (isRealItemId(snap.bottom_channel_item_id) || snap.bottom_channel === true)
                      : null;
                    const driveSku =
                      (typeof snap.motor_sku === 'string' && snap.motor_sku.trim()) ||
                      (typeof snap.drive_sku === 'string' && snap.drive_sku.trim()) ||
                      null;

                    const isDragging = draggedLineId === line.id;
                    const isDragOver = dragOverLineId === line.id;
                    return (
                      <tr
                        key={line.id}
                        draggable={!isOrdered}
                        onDragStart={!isOrdered ? (e) => handleDragStart(e, line.id) : undefined}
                        onDragOver={!isOrdered ? (e) => handleDragOver(e, line.id) : undefined}
                        onDragLeave={!isOrdered ? handleDragLeave : undefined}
                        onDrop={!isOrdered ? (e) => handleDrop(e, line.id) : undefined}
                        className={`border-b border-gray-100 transition-colors ${
                          isOrdered ? 'hover:bg-gray-50' : (isDragging ? 'opacity-50 cursor-grabbing' : 'cursor-grab hover:bg-gray-50')
                        } ${isDragOver ? 'ring-1 ring-inset ring-gray-900' : ''}`}
                      >
                        <td className="py-4 px-2 text-gray-400 w-10" title={isOrdered ? undefined : "Drag to reorder"} onClick={(e) => e.stopPropagation()}>
                          {!isOrdered && <GripVertical className="w-4 h-4" />}
                        </td>
                        <td className="py-4 px-1 text-center text-gray-500 text-sm tabular-nums w-[28px] min-w-[28px] h-[57px] min-h-[57px] align-middle">
                          {index + 1}
                        </td>
                        <td className="py-4 px-2 text-gray-700 text-sm text-left break-words leading-tight">
                          {area != null && String(area).trim() !== '' ? String(area).trim() : '—'}
                        </td>
                        <td
                          className="py-4 px-2 text-gray-700 text-sm text-left break-words leading-tight align-middle"
                          style={{ overflow: 'hidden' }}
                          title={position != null && String(position).trim() !== '' ? String(position).trim() : undefined}
                        >
                          {position != null && String(position).trim() !== '' ? String(position).trim() : '—'}
                        </td>
                        <td className="py-4 pl-4 pr-2 text-gray-900 text-sm font-medium text-center break-words leading-tight">
                          {productTypeName}
                        </td>
                        <td className="py-4 px-2 text-gray-700 text-sm text-center break-words leading-tight" title={collectionDisplay}>
                          <div>
                            <div>{collectionDisplay}</div>
                            {(isDrapery && !isDraperyTrackOnly && draperyStyleLabel) || hasSideChannel || hasBottomChannel ? (
                              <div className="text-[11px] text-gray-500 mt-0.5 flex flex-col gap-0.5">
                                {isDrapery && !isDraperyTrackOnly && draperyStyleLabel ? (
                                  <span>Style: {draperyStyleLabel}</span>
                                ) : null}
                                {hasSideChannel ? <span>Side Channel: Yes</span> : null}
                                {hasBottomChannel ? <span>Bottom Channel: Yes</span> : null}
                              </div>
                            ) : null}
                          </div>
                        </td>
                        <td className="py-4 px-2 text-gray-700 text-sm text-center leading-tight" title={driveDisplay}>
                          {(() => {
                            if (isCatalogLine) return driveDisplay;
                            const parts = driveDisplay.split('|').map((s: string) => s.trim());
                            if (parts.length >= 2) {
                              return (
                                <>
                                  {parts[0]}
                                  <br />
                                  {parts.slice(1).join(' ')}
                                  {driveSku && (
                                    <>
                                      <br />
                                      <span className="text-[11px] text-gray-500">{driveSku}</span>
                                    </>
                                  )}
                                </>
                              );
                            }
                            return (
                              <>
                                {driveDisplay}
                                {driveSku && (
                                  <>
                                    <br />
                                    <span className="text-[11px] text-gray-500">{driveSku}</span>
                                  </>
                                )}
                              </>
                            );
                          })()}
                        </td>
                        <td className="py-4 px-2 text-gray-700 text-sm text-center align-middle">
                          {isCatalogLine ? (
                            <span className="text-gray-400">—</span>
                          ) : isFilmLine ? (() => {
                            const snap = line.config_snapshot ?? {};
                            const ci = line.CatalogItems ?? {};
                            const widthM = Number(snap.roll_width_m) || Number(ci.roll_width_m) || 0;
                            const isRoll = snap.sell_mode === 'roll';
                            const rawLinearLenM = Number(snap.linear_length_m) || 0;
                            const normalizedLinearLenM = rawLinearLenM > 100 ? rawLinearLenM / 1000 : rawLinearLenM;
                            const lengthM = isRoll
                              ? (Number(snap.roll_length_m) || Number(ci.roll_length_m) || 0)
                              : normalizedLinearLenM;
                            const widthMm = Math.round(widthM * 1000);
                            const lengthMm = Math.round(lengthM * 1000);
                            if (!widthMm && !lengthMm) return <span className="text-gray-400">—</span>;
                            return (
                              <div className="text-xs leading-tight font-medium">
                                <div>{widthMm} × {lengthMm}</div>
                                <div className="text-[11px] text-gray-500 mt-0.5">
                                  {lengthM.toFixed(2)} m
                                </div>
                              </div>
                            );
                          })() : isServiceLine ? (
                            (line as any).custom_category === MADE_TO_MEASURE_CATEGORY && (line.width_m || line.height_m) ? (
                              <DimensionsStackView source={{ width_m: line.width_m, height_m: line.height_m }} />
                            ) : (
                              <span className="text-gray-400">—</span>
                            )
                          ) : (
                          <div className="inline-block">
                            <DimensionsStackView
                              source={{
                                width_m: line.width_m,
                                height_m: line.height_m,
                                width_mm: line.config_snapshot?.width_mm,
                                height_mm: line.config_snapshot?.height_mm,
                                measurements: line.config_snapshot?.measurements,
                                panels: line.config_snapshot?.panels,
                              }}
                            />
                            {(line.config_snapshot as any)?.needs_factory_review && (
                              <div
                                className="mt-1 inline-flex items-center gap-1 rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-[10px] font-medium text-amber-700"
                                title={((line.config_snapshot as any)?.factory_review_reasons || []).join('\n') || 'Needs factory review'}
                              >
                                Factory review
                              </div>
                            )}
                          </div>
                          )}
                        </td>
                        <td className="py-4 pl-2 pr-3 text-right text-gray-900 text-sm tabular-nums whitespace-nowrap">
                          {line.quantity ? line.quantity.toFixed(0) : 'N/A'}
                        </td>
                        <td className="py-4 pl-2 pr-2 text-right text-gray-900 text-sm font-medium tabular-nums whitespace-nowrap" style={{ width: '92px' }}>
                          {(() => {
                            const effective = getEffectiveLinePrices(line, useDealerPrice, dealerDiscountPctForDisplay);
                            return (
                              <div className="whitespace-nowrap text-right">
                                <span>{formatCurrency(effective.unitPrice, watch('currency'))}</span>
                              </div>
                            );
                          })()}
                        </td>
                        {/* TOTAL column: siempre unit_price × qty para que sea consistente con el unitario */}
                        <td className="py-4 pl-2 pr-4 text-right text-gray-900 text-sm font-medium tabular-nums whitespace-nowrap" style={{ width: '96px' }}>
                          {(() => {
                            const effective = getEffectiveLinePrices(line, useDealerPrice, dealerDiscountPctForDisplay);
                            const discountLabel = !isPortal && effective.isCommercialAdjusted ? commercialDiscountLabel(line) : null;
                            return (
                              <div className="whitespace-nowrap text-right">
                                <span className="font-semibold inline-flex items-center justify-end gap-1">
                                  {discountLabel && (
                                    <span
                                      className="w-1.5 h-1.5 rounded-full bg-orange-400 shrink-0"
                                      title={`Commercial discount ${discountLabel}`}
                                    />
                                  )}
                                  {formatCurrency(effective.lineTotal, watch('currency'))}
                                </span>
                                {discountLabel && (
                                  <div className="text-[11px] font-normal text-orange-600 whitespace-normal">
                                    {discountLabel}
                                  </div>
                                )}
                              </div>
                            );
                          })()}
                        </td>
                        <td className="py-4 pl-3 pr-3 whitespace-nowrap text-right" style={{ width: '140px' }}>
                          <div className="flex items-center gap-0.5 justify-end">
                            {/* Preview (CP customer view) — not applicable to service lines */}
                            {!isServiceLine && (
                              <button
                                type="button"
                                onClick={() => setPreviewLineId(line.id)}
                                className="p-1.5 hover:bg-gray-100 rounded transition-colors text-gray-600"
                                title="View configured product (customer view)"
                              >
                                <Eye className="w-4 h-4" />
                              </button>
                            )}
                            {!isOrdered && (
                              <>
                                {!isPortal && !isServiceLine && (
                                  <button
                                    onClick={() => openCommercialAdjustment(line)}
                                    className="p-1.5 hover:bg-gray-100 rounded transition-colors text-gray-600"
                                    title="Commercial adjustment"
                                  >
                                    <Settings2 className="w-4 h-4" />
                                  </button>
                                )}
                                {/* Duplicate clones the CP — not applicable to service lines */}
                                {!isServiceLine && (
                                  <button
                                    onClick={() => handleDuplicateLine(line.id)}
                                    className="p-1.5 hover:bg-gray-100 rounded transition-colors text-gray-600"
                                    title="Duplicate line"
                                  >
                                    <Copy className="w-4 h-4" />
                                  </button>
                                )}
                                <button
                                  onClick={() => handleEditLine(line.id)}
                                  className="p-1.5 hover:bg-gray-100 rounded transition-colors text-gray-600"
                                  title="Edit line"
                                >
                                  <Edit className="w-4 h-4" />
                                </button>
                                <button
                                  onClick={() => handleDeleteLine(line.id)}
                                  className="p-1.5 hover:bg-gray-100 rounded transition-colors text-gray-600"
                                  title="Delete line"
                                >
                                  <Trash2 className="w-4 h-4" />
                                </button>
                              </>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                  {/* Custom Items are created/edited in a type-aware modal (see below). */}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Proposals for this Quote — organizar proposals dentro del quote */}
      {quoteId && (
        <>
          <div className="border-t border-gray-200 my-4" aria-hidden />
          <div className="bg-white border border-gray-200 rounded-lg mb-6">
          <QuoteProposalsSection quoteId={quoteId} quoteLineCount={quoteLines.length} />
        </div>
        </>
      )}

      {/* Terms & Conditions (read-only, from Dealer template) */}
      {quoteId && (
        <div className="mb-6">
          <QuoteTermsDisplay
            orgId={activeOrganizationId}
            dealerId={quoteData?.dealer_id ?? dealerInfo?.id ?? null}
            termsTitle={quoteData?.terms_title ?? undefined}
            termsContent={quoteData?.terms_content ?? undefined}
          />
        </div>
      )}

      {/* ── Custom Item modal (type-aware: fields adapt to the selected type) ── */}
      {editingCustomDraftId && (() => {
        const d = draftServiceLines.find((x) => x.id === editingCustomDraftId);
        if (!d) return null;
        const isMTM = d.category === MADE_TO_MEASURE_CATEGORY;
        const isNew = d.id.startsWith('temp-');
        const currency = (watch('currency') as string) ?? 'USD';
        const previewTotal = (Number(d.unit_price) || 0) * Math.max(1, Number(d.qty) || 1);
        const set = (fields: Partial<ServiceLineDraft>) => updateCustomLineDraft(d.id, fields);
        return (
          <div className="fixed inset-0 bg-black bg-opacity-40 z-50 flex items-center justify-center p-6">
            <div className="bg-white rounded-lg shadow-xl w-full max-w-lg max-h-[90vh] overflow-y-auto">
              <div className="flex items-center justify-between px-6 py-5 border-b">
                <h3 className="text-base font-semibold text-gray-900">{isNew ? 'New Custom Item' : 'Edit Custom Item'}</h3>
                <button type="button" onClick={closeCustomModal} className="p-1 hover:bg-gray-100 rounded" disabled={savingServiceLines}>
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="px-6 py-5 space-y-5">
                {/* Type — drives which fields are relevant below */}
                <div>
                  <Label className="text-xs text-gray-600 mb-1.5">Type</Label>
                  <SelectShadcn value={d.category} onValueChange={(v) => set({ category: v as CustomLineCategory })}>
                    <SelectTrigger className="!h-10 !rounded-md !border-gray-300">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent className="!rounded-md">
                      {CUSTOM_LINE_CATEGORIES.map((c) => (
                        <SelectItem key={c.value} value={c.value}>{c.label}</SelectItem>
                      ))}
                    </SelectContent>
                  </SelectShadcn>
                  {isMTM && (
                    <p className="mt-1.5 text-[11px] text-amber-600">
                      Made-to-measure items require dimensions and Confirm Measures before creating the Sales Order.
                    </p>
                  )}
                </div>

                {/* Product Type & System Drive — only for made-to-measure, so the line matches
                    regular product columns in the table. */}
                {isMTM && (
                  <div className="grid grid-cols-2 gap-4">
                    <div>
                      <Label className="text-xs text-gray-600 mb-1.5">Product Type</Label>
                      <SelectShadcn value={d.product_type_id || ''} onValueChange={(v) => set({ product_type_id: v })}>
                        <SelectTrigger className="!h-10 !rounded-md !border-gray-300">
                          <SelectValue placeholder="Select…" />
                        </SelectTrigger>
                        <SelectContent className="!rounded-md">
                          {selectableProductTypes.map((pt) => (
                            <SelectItem key={pt.id} value={pt.id}>{pt.name}</SelectItem>
                          ))}
                        </SelectContent>
                      </SelectShadcn>
                    </div>
                    <div>
                      <Label className="text-xs text-gray-600 mb-1.5">System Drive</Label>
                      <SelectShadcn value={d.drive || ''} onValueChange={(v) => set({ drive: v })}>
                        <SelectTrigger className="!h-10 !rounded-md !border-gray-300">
                          <SelectValue placeholder="Select…" />
                        </SelectTrigger>
                        <SelectContent className="!rounded-md">
                          <SelectItem value="manual">Manual</SelectItem>
                          <SelectItem value="motor">Motorized</SelectItem>
                        </SelectContent>
                      </SelectShadcn>
                    </div>
                  </div>
                )}

                {/* Description — always required */}
                <div>
                  <Label className="text-xs text-gray-600 mb-1.5">Description <span className="text-red-500">*</span></Label>
                  <Input
                    autoFocus
                    value={d.name}
                    onChange={(e) => set({ name: e.target.value })}
                    placeholder={
                      d.category === 'shipping' ? 'e.g. Freight to site'
                        : d.category === 'installation' ? 'e.g. On-site installation'
                        : d.category === 'delivery' ? 'e.g. Local delivery'
                        : d.category === 'product' ? 'e.g. Motor remote control'
                        : isMTM ? 'e.g. Custom blackout panel'
                        : 'e.g. Design service'
                    }
                  />
                </div>

                {/* Location — optional context, useful for products & made-to-measure */}
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <Label className="text-xs text-gray-600 mb-1.5">Area</Label>
                    <Input value={d.area} onChange={(e) => set({ area: e.target.value })} placeholder="Optional" />
                  </div>
                  <div>
                    <Label className="text-xs text-gray-600 mb-1.5">Position</Label>
                    <Input value={d.position} onChange={(e) => set({ position: e.target.value })} placeholder="Optional" />
                  </div>
                </div>

                {/* Dimensions — only for made-to-measure */}
                {isMTM && (
                  <div className="grid grid-cols-2 gap-4">
                    <div>
                      <Label className="text-xs text-gray-600 mb-1.5">Width (mm)</Label>
                      <Input
                        inputMode="decimal"
                        value={d.width_mm}
                        onChange={(e) => set({ width_mm: e.target.value.replace(/[^0-9.]/g, '') })}
                        placeholder="e.g. 1000"
                      />
                    </div>
                    <div>
                      <Label className="text-xs text-gray-600 mb-1.5">Height (mm)</Label>
                      <Input
                        inputMode="decimal"
                        value={d.height_mm}
                        onChange={(e) => set({ height_mm: e.target.value.replace(/[^0-9.]/g, '') })}
                        placeholder="e.g. 2000"
                      />
                    </div>
                  </div>
                )}

                {/* Quantity & dealer price */}
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <Label className="text-xs text-gray-600 mb-1.5">Quantity</Label>
                    <Input
                      inputMode="numeric"
                      value={d.qty}
                      onChange={(e) => set({ qty: e.target.value.replace(/[^0-9]/g, '') })}
                      onBlur={(e) => { if (!e.target.value || Number(e.target.value) < 1) set({ qty: '1' }); }}
                    />
                  </div>
                  <div>
                    <Label className="text-xs text-gray-600 mb-1.5">Dealer price ($)</Label>
                    <Input
                      inputMode="decimal"
                      value={d.unit_price}
                      onChange={(e) => set({ unit_price: e.target.value.replace(/[^0-9.]/g, '') })}
                      placeholder="0.00"
                    />
                  </div>
                </div>

                {/* Internal costing — optional, not shown to the dealer */}
                <div className="rounded-md border border-gray-200 bg-gray-50/60 p-4">
                  <p className="text-[11px] font-medium text-gray-500 mb-3">Internal — not shown to the dealer</p>
                  <div className="grid grid-cols-2 gap-4">
                    <div>
                      <Label className="text-xs text-gray-600 mb-1.5">Cost ($)</Label>
                      <Input
                        inputMode="decimal"
                        value={d.unit_cost}
                        onChange={(e) => set({ unit_cost: e.target.value.replace(/[^0-9.]/g, '') })}
                        placeholder="0.00"
                      />
                    </div>
                    <div>
                      <Label className="text-xs text-gray-600 mb-1.5">Markup %</Label>
                      <Input
                        inputMode="decimal"
                        value={d.markup_pct}
                        onChange={(e) => set({ markup_pct: e.target.value.replace(/[^0-9.\-]/g, '') })}
                        placeholder="e.g. 30"
                      />
                    </div>
                  </div>
                </div>

                <div className="flex items-center justify-between pt-1 border-t border-gray-100">
                  <span className="text-sm text-gray-500">Line total</span>
                  <span className="text-lg font-semibold text-gray-900 tabular-nums">{formatCurrency(previewTotal, currency)}</span>
                </div>
              </div>

              <div className="flex items-center justify-end gap-2 px-6 py-4 border-t bg-gray-50">
                <button
                  type="button"
                  onClick={closeCustomModal}
                  disabled={savingServiceLines}
                  className="px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-100 rounded-md transition-colors disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => commitCustomLine(d.id)}
                  disabled={savingServiceLines || !d.name.trim() || (isMTM && (!Number(d.width_mm) || !Number(d.height_mm)))}
                  className="px-4 py-2 text-sm font-medium text-white bg-primary hover:bg-primary/90 rounded-md transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                  title={isMTM && (!Number(d.width_mm) || !Number(d.height_mm)) ? 'Enter width and height' : undefined}
                >
                  {savingServiceLines ? 'Saving…' : isNew ? 'Add Item' : 'Save Changes'}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {commercialLineId && (
        <div className="fixed inset-0 bg-black bg-opacity-40 z-50 flex items-center justify-center p-6">
          <div className="bg-white rounded-lg shadow-xl w-full max-w-2xl">
            <div className="flex items-center justify-between px-6 py-5 border-b">
              <h3 className="text-base font-semibold text-gray-900">Commercial Adjustment</h3>
              <button
                type="button"
                onClick={closeCommercialAdjustment}
                className="p-1 hover:bg-gray-100 rounded"
                disabled={savingCommercial}
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="px-6 py-5 space-y-5">
              <div className="flex items-center gap-2 py-1">
                <input
                  id="line-non-billable"
                  type="checkbox"
                  checked={commercialNonBillable}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setCommercialNonBillable(checked);
                    if (checked) {
                      setCommercialDiscountPct('');
                      setCommercialTargetUnitPrice('0');
                    }
                  }}
                  className="rounded border-gray-300"
                />
                <Label htmlFor="line-non-billable" className="text-sm font-medium">
                  Non-Billable (dealer pays $0.00)
                </Label>
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <Label className="text-xs text-gray-600 mb-1.5">Extra Discount %</Label>
                  <Input
                    type="number"
                    min="0"
                    max="100"
                    step="0.01"
                    value={commercialDiscountPct}
                    disabled={commercialNonBillable}
                    onChange={(e) => {
                      const nextPctRaw = e.target.value;
                      setCommercialDiscountPct(nextPctRaw);
                      if (!commercialLine) return;
                      const { baseUnit } = getCommercialBasePricing(commercialLine, dealerDiscountPctForDisplay);
                      const pctNum = Number(nextPctRaw);
                      if (!Number.isFinite(pctNum) || baseUnit <= 0) return;
                      const clampedPct = Math.min(100, Math.max(0, pctNum));
                      const nextTarget = Math.max(baseUnit * (1 - clampedPct / 100), 0);
                      setCommercialTargetUnitPrice(String(Number(nextTarget.toFixed(2))));
                    }}
                    placeholder="e.g. 10"
                  />
                </div>
                <div>
                  <Label className="text-xs text-gray-600 mb-1.5">Target Unit Price ($)</Label>
                  <Input
                    type="number"
                    min="0"
                    step="0.01"
                    value={commercialTargetUnitPrice}
                    disabled={commercialNonBillable}
                    onChange={(e) => {
                      const nextTargetRaw = e.target.value;
                      setCommercialTargetUnitPrice(nextTargetRaw);
                      if (!commercialLine) return;
                      const { baseUnit } = getCommercialBasePricing(commercialLine, dealerDiscountPctForDisplay);
                      const targetNum = Number(nextTargetRaw);
                      if (!Number.isFinite(targetNum) || baseUnit <= 0) return;
                      const nextPct = Math.min(100, Math.max(0, ((baseUnit - Math.max(0, targetNum)) / baseUnit) * 100));
                      setCommercialDiscountPct(String(Number(nextPct.toFixed(2))));
                    }}
                    placeholder="e.g. 500.00"
                  />
                </div>
              </div>

              {commercialPricingPreview && (
                <div className="rounded-md border border-gray-200 bg-gray-50 px-4 py-3 text-xs space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-gray-600">Base unit dealer</span>
                    <span className="font-medium text-gray-900">{formatCurrency(commercialPricingPreview.baseUnit, watch('currency'))}</span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-gray-600">Discount applied</span>
                    <span className="font-medium text-gray-900">{commercialPricingPreview.discountPct.toFixed(2)}% ({formatCurrency(commercialPricingPreview.discountAmount, watch('currency'))})</span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-gray-600">Final unit dealer</span>
                    <span className="font-semibold text-gray-900">{formatCurrency(commercialPricingPreview.finalUnit, watch('currency'))}</span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-gray-600">Final line total</span>
                    <span className="font-semibold text-gray-900">{formatCurrency(commercialPricingPreview.finalLine, watch('currency'))}</span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-gray-600">Item performance</span>
                    <span className="font-medium text-gray-900">
                      {commercialPricingPreview.finalUnit > 0 && commercialPricingPreview.unitCost > 0
                        ? `${(((commercialPricingPreview.finalUnit - commercialPricingPreview.unitCost) / commercialPricingPreview.finalUnit) * 100).toFixed(2)}% margin`
                        : 'N/A'}
                    </span>
                  </div>
                </div>
              )}

              <div>
                <Label className="text-xs text-gray-600 mb-1.5">Reason</Label>
                <Input
                  value={commercialReason}
                  onChange={(e) => setCommercialReason(e.target.value)}
                  placeholder="Warranty, company error, courtesy..."
                />
              </div>

              <div>
                <Label className="text-xs text-gray-600 mb-1.5">Internal note (optional)</Label>
                <Input
                  value={commercialNote}
                  onChange={(e) => setCommercialNote(e.target.value)}
                  placeholder="Extra context for internal team"
                />
              </div>
            </div>
            <div className="flex items-center justify-end gap-2 px-6 py-4 border-t bg-gray-50/60">
              <button
                type="button"
                onClick={closeCommercialAdjustment}
                className="px-3 py-2 text-sm rounded border border-gray-300 text-gray-700 hover:bg-gray-50"
                disabled={savingCommercial}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={saveCommercialAdjustment}
                className="px-3 py-2 text-sm rounded bg-primary text-white hover:bg-primary/90 disabled:opacity-50"
                disabled={savingCommercial}
              >
                {savingCommercial ? 'Saving...' : 'Save'}
              </button>
            </div>
          </div>
        </div>
      )}

      {globalCommercialOpen && (
        <div className="fixed inset-0 bg-black bg-opacity-40 z-50 flex items-center justify-center p-6">
          <div className="bg-white rounded-lg shadow-xl w-full max-w-md">
            <div className="flex items-center justify-between px-6 py-5 border-b">
              <h3 className="text-base font-semibold text-gray-900">Global Commercial Discount</h3>
              <button
                type="button"
                onClick={() => {
                  if (savingGlobalCommercial) return;
                  setGlobalCommercialOpen(false);
                }}
                className="p-1 hover:bg-gray-100 rounded"
                disabled={savingGlobalCommercial}
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="px-6 py-5 space-y-5">
              {(() => {
                const summary = summarizeGlobalDiscount(quoteLines);
                if (summary.adjustedCount === 0) return null;
                const currency = watch('currency');
                const discountAmount = Math.max(summary.listTotal - summary.currentTotal, 0);
                return (
                  <div className="rounded-md border border-orange-200 bg-orange-50 px-3 py-2.5 text-xs text-gray-700 space-y-1.5">
                    <p className="font-medium text-gray-900">
                      {summary.uniformPct != null
                        ? `Currently applied: ${summary.uniformPct}% on all ${summary.lineCount} lines`
                        : summary.breakdown.length === 1
                          ? `Currently applied: ${summary.breakdown[0].label} on ${summary.adjustedCount} of ${summary.lineCount} lines`
                          : `Discount applied on ${summary.adjustedCount} of ${summary.lineCount} lines`}
                    </p>
                    {summary.breakdown.length > 1 && (
                      <p>{summary.breakdown.map((entry) => `${entry.count} at ${entry.label}`).join(' · ')}</p>
                    )}
                    <div className="flex items-center justify-between">
                      <span>List price</span>
                      <span className="tabular-nums">{formatCurrency(summary.listTotal, currency)}</span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span>Discount</span>
                      <span className="tabular-nums text-orange-700">−{formatCurrency(discountAmount, currency)}</span>
                    </div>
                    <div className="flex items-center justify-between font-medium text-gray-900">
                      <span>Price with discount</span>
                      <span className="tabular-nums">{formatCurrency(summary.currentTotal, currency)}</span>
                    </div>
                    <p className="text-[11px] text-gray-500">Line totals, before tax.</p>
                  </div>
                );
              })()}
              <div>
                <Label className="text-xs text-gray-600 mb-1.5">Discount % for all lines</Label>
                <Input
                  type="number"
                  min="0"
                  max="100"
                  step="0.01"
                  value={globalCommercialDiscountPct}
                  onChange={(e) => setGlobalCommercialDiscountPct(e.target.value)}
                  placeholder="e.g. 10"
                />
              </div>
              <div>
                <Label className="text-xs text-gray-600 mb-1.5">Reason</Label>
                <Input
                  value={globalCommercialReason}
                  onChange={(e) => setGlobalCommercialReason(e.target.value)}
                  placeholder="Seasonal offer, strategic discount..."
                />
              </div>
              <div>
                <Label className="text-xs text-gray-600 mb-1.5">Internal note (optional)</Label>
                <Input
                  value={globalCommercialNote}
                  onChange={(e) => setGlobalCommercialNote(e.target.value)}
                  placeholder="Optional context for internal team"
                />
              </div>
              <p className="text-xs text-gray-500">
                This applies the same discount to each quote line one by one.
              </p>
            </div>
            <div className="flex items-center justify-end gap-2 px-6 py-4 border-t bg-gray-50/60">
              <button
                type="button"
                onClick={() => setGlobalCommercialOpen(false)}
                className="px-3 py-2 text-sm rounded border border-gray-300 text-gray-700 hover:bg-gray-50"
                disabled={savingGlobalCommercial}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={applyGlobalCommercialAdjustment}
                className="px-3 py-2 text-sm rounded bg-primary text-white hover:bg-primary/90 disabled:opacity-50"
                disabled={savingGlobalCommercial}
              >
                {savingGlobalCommercial ? 'Applying...' : 'Apply to all lines'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Product Configurator Modal */}
      {showConfigurator && quoteId && (
        <div className="fixed inset-0 bg-black bg-opacity-50 z-50 flex items-center justify-center p-4 overscroll-none">
          <div className="bg-white rounded-lg shadow-xl w-full max-w-6xl max-h-[90vh] overflow-hidden flex flex-col">
            <div className="flex items-center justify-between p-4 border-b">
              <h2 className="text-lg font-semibold">
                {editingLineId ? 'Edit Quote Line' : 'Add Quote Line'}
              </h2>
              <button
                onClick={() => {
                  setShowConfigurator(false);
                  setEditingLineId(null);
                  setInitialLineConfig(undefined);
                  clearConfiguratorDraft();
                }}
                className="p-1 hover:bg-gray-100 rounded transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto overscroll-contain">
              <ProductConfigurator
                quoteId={quoteId}
                onComplete={handleProductConfigComplete}
                onClose={() => {
                  setShowConfigurator(false);
                  setEditingLineId(null);
                  setInitialLineConfig(undefined);
                  clearConfiguratorDraft();
                }}
                initialConfig={initialLineConfig}
                dealerId={dealerInfo?.id ?? quoteData?.dealer_id ?? null}
              />
            </div>
          </div>
        </div>
      )}

      {/* Configured Product — Customer view (popup) */}
      {previewLineId && (() => {
        const line = quoteLines.find((l: any) => l.id === previewLineId) as any;
        if (!line) return null;
        const config = line.config_snapshot ?? {};
        const productTypeName = line.ProductType?.name || line.product_type || config.productType || '—';
        const productTypeSlug = (productTypeName || '').toLowerCase().replace(/\s+/g, '-') || '—';
        const driveTypeRaw = line.drive_type ?? config.operatingSystem ?? config.drive_type;
        const driveDisplay = driveTypeRaw === 'motor' || driveTypeRaw === 'motorized' ? 'motorized' : driveTypeRaw === 'manual' ? 'manual' : driveTypeRaw || 'Not selected';
        const dimensionsSource = {
          width_m: line.width_m,
          height_m: line.height_m,
          width_mm: config.width_mm,
          height_mm: config.height_mm,
          measurements: config.measurements,
          panels: config.panels,
        };
        const accessoryCount = line.Accessories?.length ?? 0;
        const accessoriesLabel = accessoryCount === 0 ? '0 items' : `${accessoryCount} item${accessoryCount !== 1 ? 's' : ''}`;
        const hardwareColor = config.hardwareColor ?? config.hardware_color ?? null;
        const hardwareColorDisplay = hardwareColor ? String(hardwareColor).charAt(0).toUpperCase() + String(hardwareColor).slice(1) : 'Not selected';
        const isRealItemId = (v: unknown): boolean =>
          typeof v === 'string' && v.trim().length > 10 && v.toUpperCase() !== 'NONE';
        const hasCassette = isRealItemId(config.headbox_item_id);
        const hasSideChannel = isRealItemId(config.side_channel_item_id);
        const mountingParts = [config.installationType ?? line.installation_type, config.installationLocation ?? line.installation_location].filter(Boolean);
        const mountingDisplay = mountingParts.length ? mountingParts.join(' / ') : 'Not selected';
        const qty = line.quantity ?? line.qty ?? 1;
        const unitPrice = line.unit_msrp != null ? Number(line.unit_msrp) : (line.msrp != null && qty > 0 ? Number(line.msrp) / qty : 0);
        const lineTotal = line.msrp != null ? Number(line.msrp) : unitPrice * qty;
        const isFilmPreview = line.product_type === 'window_film';
        const previewProductType = String(line.product_type || config.productType || '').toLowerCase().replace(/_/g, '-');
        const isAwningExtensiblePreview = previewProductType === 'awning';
        const isAwningFamilyPreview = isAwningExtensiblePreview || previewProductType === 'awning-vertical';
        const projectionMmPreview = Number(config.projection_mm) || (line.height_m ? Math.round(line.height_m * 1000) : null);
        const filmSnap = line.config_snapshot ?? {};
        const rawLinearLenM = Number(filmSnap.linear_length_m) || 0;
        const normalizedLinearLenM = rawLinearLenM > 100 ? rawLinearLenM / 1000 : rawLinearLenM;
        const filmSellMode = filmSnap.sell_mode === 'linear' ? 'Linear Meter' : 'Full Roll';
        const filmWidthM = Number(filmSnap.roll_width_m) || Number(line.CatalogItems?.roll_width_m) || 0;
        const filmWidthIn = Number(filmSnap.roll_width_inches) || Number(filmSnap.film_width) || Math.round(filmWidthM * 39.3701);
        const filmLengthM =
          filmSnap.sell_mode === 'roll'
            ? (Number(filmSnap.roll_length_m) || Number(line.CatalogItems?.roll_length_m) || 0)
            : normalizedLinearLenM;

        const spec = (label: string, value: string | number | React.ReactNode) => (
          <div key={label} className="flex justify-between gap-4 py-1 text-sm">
            <span className="text-gray-600 shrink-0">{label}</span>
            <span className="text-gray-900 text-right font-medium">{value}</span>
          </div>
        );
        const fabricM2 = (() => {
          const bomSnap = line.bom_preview_snapshot;
          const items = bomSnap?.items;
          if (!Array.isArray(items)) return null;
          const roll = items.find((i: any) => i.kind === 'roll' || i.role === 'fabric');
          return roll?.qty != null ? Number(roll.qty) : null;
        })();

        return (
          <div className="fixed inset-0 bg-black bg-opacity-50 z-50 flex items-center justify-center p-4" onClick={() => setPreviewLineId(null)}>
            <div
              className="bg-white rounded-lg shadow-xl w-full max-w-lg overflow-hidden"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between p-4 border-b border-gray-200">
                <h2 className="text-lg font-semibold text-foreground">Configured Product</h2>
                <button
                  type="button"
                  onClick={() => setPreviewLineId(null)}
                  className="p-1.5 hover:bg-gray-100 rounded transition-colors text-gray-600"
                  aria-label="Close"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
              <div className="p-6 space-y-6">
                {/* FABRIC TECHNICAL DATA */}
                <div>
                  <h3 className="text-xs font-bold text-gray-700 uppercase tracking-wider mb-3">Fabric technical data</h3>
                  <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-sm">
                    <div className="space-y-1">
                      <div><span className="text-gray-600">SKU:</span> <span className="text-gray-900 font-medium">{line.CatalogItems?.sku ?? line.sku ?? '—'}</span></div>
                      <div><span className="text-gray-600">Variant:</span> <span className="text-gray-900 font-medium">{line.variant_name ?? '—'}</span></div>
                    </div>
                    <div>
                      <span className="text-gray-600">Description:</span> <span className="text-gray-900 font-medium">{line.collection_name ?? '—'}</span>
                    </div>
                  </div>
                </div>

                {/* PRODUCT SPECIFICATIONS */}
                <div>
                  <h3 className="text-xs font-bold text-gray-700 uppercase tracking-wider mb-3">Product specifications</h3>
                  <div className="grid grid-cols-2 gap-x-8 gap-y-0 text-sm">
                    <div className="space-y-0">
                      {spec('Product Type', productTypeSlug)}
                      {spec('Position', line.position != null && String(line.position).trim() !== '' ? String(line.position).trim() : '—')}
                      {spec('Mounting', mountingDisplay)}
                      {!isFilmPreview && spec('Drive Type', driveDisplay)}
                      {isAwningFamilyPreview && spec('System', isAwningExtensiblePreview ? 'Retractable' : 'Vertical')}
                      {isAwningExtensiblePreview && projectionMmPreview != null && spec('Projection', `${projectionMmPreview} mm`)}
                      {!isFilmPreview && !isAwningFamilyPreview && spec('Fabric Drop', (() => { const fd = config.fabricDrop ?? config.fabric_drop; return fd ? String(fd).charAt(0).toUpperCase() + String(fd).slice(1) : '—'; })())}
                      {!isFilmPreview && !isAwningFamilyPreview && spec('Hardware Color', hardwareColorDisplay)}
                    </div>
                    <div className="space-y-0">
                      {isFilmPreview ? (
                        <>
                          {spec('Roll Width', `${filmWidthIn}" (${filmWidthM.toFixed(2)} m)`)}
                          {spec('Sell Mode', filmSellMode)}
                          {spec('Length', `${filmLengthM.toFixed(2)} m`)}
                          {spec('Qty', line.quantity ?? 1)}
                        </>
                      ) : (
                        <>
                          {spec(isAwningExtensiblePreview ? 'Line × Projection' : 'Dimensions', (
                            <span className="block pb-2 min-h-[1.5rem]">
                              <DimensionsStackView source={dimensionsSource} />
                            </span>
                          ))}
                          {fabricM2 != null && spec('Total fabric', `${fabricM2.toFixed(2)} m²`)}
                          {spec('Accessories', accessoriesLabel)}
                          {!isAwningFamilyPreview && spec('Cassette', hasCassette ? 'Yes' : 'No')}
                          {!isAwningFamilyPreview && spec('Side Channel', hasSideChannel ? 'Yes' : 'No')}
                        </>
                      )}
                    </div>
                  </div>
                </div>

                <div className="border-t border-gray-200 pt-4 flex justify-between items-center">
                  <span className="text-sm text-gray-600">Qty {qty} × {formatCurrency(unitPrice, watch('currency'))}</span>
                  <span className="text-lg font-semibold text-gray-900">{formatCurrency(lineTotal, watch('currency'))}</span>
                </div>
              </div>
            </div>
          </div>
        );
      })()}
      <ConfirmDialog
        isOpen={approveConfirmOpen}
        onClose={handleCloseApproveConfirm}
        onConfirm={() => {
          void handleConfirmApprove();
        }}
        title="Create Order"
        message="This will approve the quote and create a Sales Order. This action cannot be undone. Continue?"
        confirmText="Create Order"
        cancelText="Cancel"
        variant="warning"
        isLoading={isSaving || isUpdating}
      />
      <ConfirmDialog
        isOpen={cancelConfirmOpen}
        onClose={() => setCancelConfirmOpen(false)}
        onConfirm={() => { void handleCancelQuote(); }}
        title="Cancel Quote"
        message="Are you sure you want to cancel this quote? This action cannot be undone."
        confirmText="Cancel Quote"
        cancelText="Go Back"
        variant="danger"
        isLoading={isSaving}
      />
      <ConfirmDialog
        isOpen={deleteConfirmOpen}
        onClose={() => setDeleteConfirmOpen(false)}
        onConfirm={handleDeleteDraftQuote}
        title="Delete Quote"
        message={`Are you sure you want to delete quote ${quoteData?.quote_no || ''}? This action cannot be undone.`}
        confirmText="Delete"
        cancelText="Cancel"
        variant="danger"
        isLoading={isDeleting}
      />
      <ConfirmDialog
        isOpen={!!deleteLineConfirmId}
        onClose={() => setDeleteLineConfirmId(null)}
        onConfirm={confirmDeleteLine}
        title="Delete Quote Line"
        message="Are you sure you want to delete this line? This action cannot be undone."
        confirmText="Delete"
        cancelText="Cancel"
        variant="danger"
        isLoading={isDeletingLine}
      />
    </div>
  );
}
