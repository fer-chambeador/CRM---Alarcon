import { NextRequest, NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase'
import { normalizeMexicanPhone } from '@/lib/phoneNormalize'
import { normalizePuesto } from '@/lib/vambeNormalize'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

/**
 * GET /api/cron/sync-plataforma?dias=2
 *
 * Fuente de leads #3 (Fer, 8-dic-2026): cuentas de empresa que se registran en
 * panel.chambas.ai. Se leen de la BD de ChambasAI (la misma que expone el MCP
 * de Chambas) a través de la Fuente de Verdad: /api/registros-plataforma.
 *
 * - Cuenta nueva (sin lead con ese correo ni ese teléfono) → lead con
 *   canal_adquisicion = 'Plataforma'. Si ya pagó una vacante entra como 'convertido'.
 * - Lead que ya existe → solo se llenan los campos vacíos (empresa, teléfono, puesto).
 * - Idempotente: correrlo N veces no duplica. Solo regresa conteos (sin datos personales).
 *
 * Lo dispara cada 10 min el workflow .github/workflows/sync-plataforma.yml.
 * Requiere PLATAFORMA_SYNC_KEY (la misma en Railway y en Vercel/Fuente de Verdad).
 */
const FV = process.env.FUENTE_VERDAD_URL || 'https://chambas-customers.vercel.app'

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

export async function GET(req: NextRequest) {
  const key = process.env.PLATAFORMA_SYNC_KEY
  if (!key) return NextResponse.json({ ok: false, error: 'not_configured', detalle: 'Falta PLATAFORMA_SYNC_KEY' }, { status: 503 })

  const dias = Math.min(Math.max(Number(new URL(req.url).searchParams.get('dias')) || 2, 1), 60)
  let registros: Registro[] = []
  try {
    const r = await fetch(`${FV}/api/registros-plataforma?dias=${dias}`, { headers: { 'x-sync-key': key }, cache: 'no-store' })
    if (!r.ok) return NextResponse.json({ ok: false, error: 'fv_error', status: r.status }, { status: 502 })
    const j = await r.json() as { registros?: Registro[] }
    registros = j.registros || []
  } catch (e) {
    return NextResponse.json({ ok: false, error: 'fv_unreachable', detalle: String(e) }, { status: 502 })
  }

  const supabase = createServiceClient()
  let creados = 0, actualizados = 0, sin_cambios = 0, errores = 0

  for (const reg of registros) {
    const email = String(reg.email || '').toLowerCase().trim()
    if (!email) continue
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

  console.log(`[sync-plataforma] dias=${dias} recibidos=${registros.length} creados=${creados} actualizados=${actualizados} errores=${errores}`)
  return NextResponse.json({ ok: true, dias, recibidos: registros.length, creados, actualizados, sin_cambios, errores })
}
