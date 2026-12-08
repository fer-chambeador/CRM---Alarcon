import { NextRequest, NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase'
import { normalizeMexicanPhone } from '@/lib/phoneNormalize'
import { normalizePuesto } from '@/lib/vambeNormalize'
import { neon } from '@neondatabase/serverless'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

/**
 * GET /api/cron/sync-plataforma?dias=2
 *
 * Fuente de leads #3 (Fer, 8-dic-2026): cuentas de empresa que se registran en
 * panel.chambas.ai. El CRM lee DIRECTO la BD de ChambasAI (la misma del MCP de
 * Chambas), solo lectura. No depende de la Fuente de Verdad ni de Vercel.
 *
 * - Cuenta nueva (sin lead con ese correo ni ese teléfono) → lead con
 *   canal_adquisicion = 'Plataforma'. Si ya pagó una vacante entra como 'convertido'.
 * - Lead que ya existe → solo se llenan los campos vacíos (empresa, teléfono, puesto).
 * - Idempotente: correrlo N veces no duplica. Solo regresa conteos (sin datos personales).
 *
 * Lo dispara cada 10 min el workflow .github/workflows/sync-plataforma.yml.
 * Requiere en Railway: PLATAFORMA_DATABASE_URL (connection string de la BD de la
 * plataforma; idealmente un usuario de solo lectura).
 */
const Q = `
SELECT lower(btrim(u.email)) email, u.name nombre, u.phone telefono, u.created_at creado_en,
  (SELECT c.name FROM company c WHERE c."userId"=u.id AND c.deleted_at IS NULL ORDER BY c.created_at DESC LIMIT 1) empresa,
  (SELECT jp.name FROM vacancy v JOIN "user" t ON t.id=v."userId" JOIN job_position jp ON jp.id=v."jobPositionId"
     WHERE COALESCE(t."adminId",t.id)=u.id AND v.deleted_at IS NULL ORDER BY v.created_at LIMIT 1) puesto,
  (EXISTS (SELECT 1 FROM vacancy_payment p JOIN "user" t ON t.id=p.user_id
             WHERE COALESCE(t."adminId",t.id)=u.id AND p.deleted_at IS NULL AND p.paid_at IS NOT NULL
               AND p.status IN ('paid','active','expired','cancelled'))
   OR EXISTS (SELECT 1 FROM subscription_credit_accounts s WHERE s.owner_user_id=u.id AND s.stripe_subscription_id IS NOT NULL)) pago
FROM "user" u
WHERE u.deleted_at IS NULL AND (u."adminId" IS NULL OR u."adminId"=u.id)
  AND u.created_at > now() - make_interval(days => $1::int)
  AND u.email NOT ILIKE '%@chambas.ai'
ORDER BY u.created_at`

type Registro = {
  email: string
  nombre: string | null
  telefono: string | null
  empresa: string | null
  puesto: string | null
  creado_en: string
  pago: boolean
}

const last10 = (v: unknown) => String(v ?? '').replace(/\D/g, '').slice(-10)

const palabras = (v: unknown) =>
  String(v ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z ]/g, ' ').split(/\s+/).filter(Boolean)

const NEGOCIO = /\b(sa|cv|sc|grupo|ingenieria|restaurante|rest|tacos|taqueria|cafe|cafeteria|pizza|sushi|bar|hotel|farmacia|tienda|abarrotes|servicios|soluciones|consultores|clinica|dental|spa|salon|estetica|lavanderia|transportes?|logistica|seguridad|inmobiliaria|tecnocasa|comercializadora|distribuidora|fries|burger|cocina|panaderia|pasteleria|taller|constructora)\b/

/** true si la "empresa" es solo el nombre de la persona (todas sus palabras están en el nombre). */
function empresaEsPersona(empresa: string | null, nombre: string | null): boolean {
  const e = palabras(empresa), n = palabras(nombre)
  if (!e.length || !n.length) return false
  if (e.length === 1 && n.length > 1 && e[0].length <= 3) return false // siglas tipo "SPM"
  return e.every(w => n.includes(w)) && n.length >= e.length && e.length <= 4 && !NEGOCIO.test(e.join(' '))
}

export async function GET(req: NextRequest) {
  const dbUrl = process.env.PLATAFORMA_DATABASE_URL
  if (!dbUrl) return NextResponse.json({ ok: false, error: 'not_configured', detalle: 'Falta PLATAFORMA_DATABASE_URL en Railway' }, { status: 503 })

  const dias = Math.min(Math.max(Number(new URL(req.url).searchParams.get('dias')) || 2, 1), 60)
  let registros: Registro[] = []
  try {
    const sql = neon(dbUrl)
    registros = (await sql(Q, [dias])) as unknown as Registro[]
  } catch (e) {
    return NextResponse.json({ ok: false, error: 'db_error', detalle: String((e as Error)?.message || e) }, { status: 502 })
  }

  const supabase = createServiceClient()
  let creados = 0, actualizados = 0, sin_cambios = 0, errores = 0

  let descartados = 0
  for (const reg of registros) {
    const email = String(reg.email || '').toLowerCase().trim()
    if (!email) continue
    // Reglas de Fer (8-dic-2026): sin teléfono → fuera; empresa = nombre de la persona → fuera (no es empresa real)
    if (last10(reg.telefono).length < 10 || (!reg.pago && empresaEsPersona(reg.empresa, reg.nombre))) { descartados++; continue }
    const telefono = reg.telefono ? (normalizeMexicanPhone(reg.telefono) || reg.telefono) : null
    const tel10 = last10(reg.telefono)
    const puesto = reg.puesto ? normalizePuesto(reg.puesto) : null

    // Dedupe: mismo correo o mismo teléfono (últimos 10 dígitos; el CRM guarda varios formatos)
    let { data: existing } = await supabase.from('leads').select('id, empresa, telefono, puesto').eq('email', email).limit(1).maybeSingle()
    if (!existing && tel10.length === 10) {
      const r2 = await supabase.from('leads').select('id, empresa, telefono, puesto').ilike('telefono', `%${tel10}`).limit(1).maybeSingle()
      existing = r2.data
    }

    if (existing) {
      const updates: Record<string, unknown> = {}
      if (reg.empresa && !existing.empresa) updates.empresa = reg.empresa
      if (telefono && !existing.telefono) updates.telefono = telefono
      if (puesto && !existing.puesto) updates.puesto = puesto
      if (Object.keys(updates).length) {
        const { error } = await supabase.from('leads').update(updates).eq('id', existing.id)
        if (error) errores++; else actualizados++
      } else sin_cambios++
      continue
    }

    const status = reg.pago ? 'convertido' : 'nuevo'
    const { data: nuevo, error } = await supabase.from('leads').insert({
      email,
      nombre: reg.nombre,
      empresa: reg.empresa,
      telefono,
      puesto,
      canal_adquisicion: 'Plataforma',
      status,
      tipo_evento: 'registro_plataforma',
    }).select('id').maybeSingle()
    if (error || !nuevo) {
      errores++
      console.error(`[sync-plataforma] INSERT_ERR email=${email} err=${error?.message}`)
      continue
    }
    creados++
    await supabase.from('lead_actividad').insert({
      lead_id: nuevo.id,
      tipo: 'slack_update',
      descripcion: `Lead creado desde la plataforma (registro ${String(reg.creado_en).slice(0, 10)})`,
      metadata: { source: 'plataforma', status_inicial: status },
    })
  }

  console.log(`[sync-plataforma] dias=${dias} recibidos=${registros.length} descartados=${descartados} creados=${creados} actualizados=${actualizados} errores=${errores}`)
  return NextResponse.json({ ok: true, dias, recibidos: registros.length, descartados, creados, actualizados, sin_cambios, errores })
}
