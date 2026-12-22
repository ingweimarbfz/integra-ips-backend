// =====================================================================
// IIPS-040 · Notas de enfermería
// · Traslado asistencial (TAB/TAM): la nota del paciente que se traslada.
// · Eventos y emergencias (gestión del riesgo): historia de atención de primeros auxilios por cada paciente atendido.
// Contenido según la norma colombiana:
//   · Res. 1995 de 1999 (historia clínica): identificación del usuario, registros con fecha y hora, nombre completo
//     y firma de quien registra; integralidad, secuencialidad y racionalidad científica.
//   · Res. 866 de 2021 (datos clínicos relevantes): identificación del usuario, contacto con el servicio
//     (fecha, hora, lugar, modalidad), diagnósticos (CIE-10), tecnologías en salud usadas (procedimientos,
//     medicamentos e insumos) y egreso o destino del paciente.
// La nota la firma quien atiende y después el director del área (Gestión del riesgo / Socorro y Operaciones).
// Una vez firmada por quien atiende no se modifica (la historia clínica no se corrige, se adiciona).
// =====================================================================
module.exports = (app, deps) => {
  const { supabase, auth, h, fail, clean, canAccessSite, todayBogota, directors } = deps
  const httpError = (status, message) => Object.assign(new Error(message), { status })
  const hx = (fn) => h(async (req, res) => { try { await fn(req, res) } catch (e) { if (e.status) return fail(res, e.message, e.status); throw e } })
  const ROLES = ['administrador', 'empleado', 'conductor', 'voluntario']
  const fullName = (u) => (u ? `${u.name} ${u.last_name}`.trim() : null)
  const KINDS = { traslado: 'Nota de enfermería · Traslado asistencial', evento: 'Nota de enfermería · Atención de primeros auxilios (eventos y emergencias)' }
  const DISPOSITIONS = { traslado_ips: 'Trasladado a IPS', manejo_sitio: 'Manejo en el sitio', remitido: 'Remitido a consulta', desistimiento: 'Desistimiento voluntario', fallecido: 'Fallecido' }
  const SELECT = '*, trip:vehicle_trips(id, code, vehicle_id, vehicles(movil, plate, site_id), vehicle_transfers(*)), event:gso_events(id, code, name, place, area, site_id), author:users!nursing_notes_author_id_fkey(id, name, last_name, identification, role), director:users!nursing_notes_director_id_fkey(id, name, last_name, identification), site:sites(name)'

  const txt = (v, max = 4000) => clean(v)?.slice(0, max) ?? null
  const num = (v) => (v === '' || v == null || Number.isNaN(Number(v)) ? null : Number(v))
  const dto = (n) => ({
    id: n.id, code: n.code, kind: n.kind, kindLabel: KINDS[n.kind], status: n.status, siteName: n.site?.name ?? null,
    trip: n.trip ? { id: n.trip.id, code: n.trip.code, movil: n.trip.vehicles?.movil, plate: n.trip.vehicles?.plate } : null,
    event: n.event ? { id: n.event.id, code: n.event.code, name: n.event.name, area: n.event.area } : null,
    attendedAt: n.attended_at, place: n.place, patient: n.patient || {}, reason: n.reason, eventType: n.event_type, background: n.background,
    vitals: n.vitals || [], assessment: n.assessment, diagnoses: n.diagnoses || [], procedures: n.procedures, medications: n.medications,
    supplies: n.supplies || [], evolution: n.evolution, outcome: n.outcome, disposition: n.disposition, dispositionLabel: DISPOSITIONS[n.disposition] || null,
    receivingEntity: n.receiving_entity, receivedBy: n.received_by, refusal: n.refusal,
    author: n.author ? { id: n.author.id, fullName: fullName(n.author), identification: n.author.identification, signedAt: n.author_signed_at, signatureUrl: n.author_signature_url } : null,
    director: n.director_signed_at ? { id: n.director?.id, fullName: fullName(n.director), identification: n.director?.identification, signedAt: n.director_signed_at, signatureUrl: n.director_signature_url } : null,
    createdAt: n.created_at, updatedAt: n.updated_at
  })
  const load = async (req, id) => {
    const { data, error } = await supabase.from('nursing_notes').select(SELECT).eq('id', Number(id)).maybeSingle()
    if (error) throw error
    if (!data || (data.site_id && !canAccessSite(req, data.site_id) && data.author_id !== req.user.id)) throw httpError(404, 'Nota de enfermería no encontrada')
    return data
  }
  const nextCode = async () => {
    const year = todayBogota().slice(0, 4)
    const { data } = await supabase.from('nursing_notes').select('code').ilike('code', `NE-${year}-%`)
    const max = (data || []).reduce((m, r) => Math.max(m, Number(String(r.code).split('-')[2]) || 0), 0)
    return `NE-${year}-${String(max + 1).padStart(4, '0')}`
  }
  // Insumos ya registrados en el traslado (dotación de la ambulancia) o en el evento: se copian a la nota.
  const sourceSupplies = async (kind, id) => {
    if (kind === 'traslado') {
      const { data } = await supabase.from('vehicle_trip_supplies').select('quantity, observation, item:inventory_items(name, lot, unit)').eq('trip_id', id)
      return (data || []).map((s) => ({ name: s.item?.name, quantity: Number(s.quantity), lot: s.item?.lot || null, unit: s.item?.unit || null }))
    }
    const { data } = await supabase.from('gso_event_supplies').select('quantity, observation, item:inventory_items(name, lot, unit)').eq('event_id', id)
    return (data || []).map((s) => ({ name: s.item?.name, quantity: Number(s.quantity), lot: s.item?.lot || null, unit: s.item?.unit || null }))
  }
  const VITAL_KEYS = ['time', 'ta', 'fc', 'fr', 'temp', 'spo2', 'glucose', 'glasgow', 'pain']
  const rowOf = (b) => {
    const p = b.patient || {}
    const e = []
    if (!clean(p.names)) e.push('Escribe los nombres del paciente')
    if (!clean(p.docNumber) && !b.refusal && !clean(p.unidentified)) e.push('Escribe el documento del paciente (o márcalo como no identificado)')
    if (!clean(b.reason)) e.push('Escribe el motivo de consulta o lo que le pasó al paciente')
    if (b.disposition && !DISPOSITIONS[b.disposition]) e.push('Destino del paciente inválido')
    if (b.disposition === 'traslado_ips' && !clean(b.receivingEntity)) e.push('Indica la IPS que recibe al paciente')
    const attended = clean(b.attendedAt) ? new Date(b.attendedAt) : new Date()
    if (Number.isNaN(attended.getTime())) e.push('Fecha y hora de la atención inválida')
    if (e.length) throw httpError(400, e.join('. '))
    return {
      attended_at: attended.toISOString(), place: txt(b.place, 200),
      patient: {
        docType: txt(p.docType, 10), docNumber: txt(String(p.docNumber || '').replace(/\s+/g, ''), 20), names: txt(p.names, 80), surnames: txt(p.surnames, 80),
        birthDate: txt(p.birthDate, 10), age: num(p.age), sex: ['F', 'M', 'I'].includes(p.sex) ? p.sex : null, eps: txt(p.eps, 80), regimen: txt(p.regimen, 30),
        phone: txt(p.phone, 20), address: txt(p.address, 160), contactName: txt(p.contactName, 80), contactPhone: txt(p.contactPhone, 20), unidentified: Boolean(p.unidentified)
      },
      reason: txt(b.reason), event_type: txt(b.eventType, 40), background: txt(b.background),
      vitals: (Array.isArray(b.vitals) ? b.vitals : []).slice(0, 12).map((v) => Object.fromEntries(VITAL_KEYS.map((k) => [k, txt(v[k], 12)]))).filter((v) => VITAL_KEYS.slice(1).some((k) => v[k])),
      assessment: txt(b.assessment), diagnoses: (Array.isArray(b.diagnoses) ? b.diagnoses : []).slice(0, 6).map((d) => ({ code: txt(d.code, 10)?.toUpperCase() ?? null, description: txt(d.description, 200) })).filter((d) => d.description || d.code),
      procedures: txt(b.procedures), medications: txt(b.medications),
      supplies: (Array.isArray(b.supplies) ? b.supplies : []).slice(0, 60).map((s) => ({ name: txt(s.name, 120), quantity: num(s.quantity), lot: txt(s.lot, 40), unit: txt(s.unit, 20) })).filter((s) => s.name),
      evolution: txt(b.evolution), outcome: txt(b.outcome, 400), disposition: DISPOSITIONS[b.disposition] ? b.disposition : null,
      receiving_entity: txt(b.receivingEntity, 160), received_by: txt(b.receivedBy, 120), refusal: Boolean(b.refusal), updated_at: new Date().toISOString()
    }
  }

  // IIPS-040 · Quién hace notas: en el traslado, el conductor y la tripulación (auxiliar, médico); en el evento,
  // el coordinador y el personal que el coordinador o el administrador autorizó para la atención.
  const canWrite = async (user, kind, id) => {
    if (user.role === 'administrador') return true
    if (kind === 'traslado') {
      const { data: t } = await supabase.from('vehicle_trips').select('driver_id, vehicle_trip_crew(user_id)').eq('id', id).maybeSingle()
      return Boolean(t && (t.driver_id === user.id || (t.vehicle_trip_crew || []).some((c) => c.user_id === user.id)))
    }
    const { data: ev } = await supabase.from('gso_events').select('coordinator:volunteers!gso_events_coordinator_id_fkey(document), gso_event_personnel(user_id, can_care, volunteers(document))').eq('id', id).maybeSingle()
    if (!ev) return false
    if (ev.coordinator?.document && ev.coordinator.document === user.identification) return true
    return (ev.gso_event_personnel || []).some((p) => p.can_care && ((p.user_id && p.user_id === user.id) || (p.volunteers?.document && p.volunteers.document === user.identification)))
  }
  app.get('/notas-enfermeria-permiso', auth(ROLES), hx(async (req, res) => res.send({ canCreate: await canWrite(req.user, req.query.tipo === 'traslado' ? 'traslado' : 'evento', Number(req.query.id)) })))
  app.get('/notas-enfermeria', auth(ROLES), hx(async (req, res) => {
    let q = supabase.from('nursing_notes').select(SELECT).order('attended_at', { ascending: false }).limit(200)
    if (Number(req.query.traslado)) q = q.eq('trip_id', Number(req.query.traslado))
    if (Number(req.query.evento)) q = q.eq('event_id', Number(req.query.evento))
    if (clean(req.query.documento)) q = q.eq('patient->>docNumber', clean(req.query.documento).replace(/\s+/g, ''))
    const { data, error } = await q
    if (error) throw error
    res.send(data.filter((n) => !n.site_id || canAccessSite(req, n.site_id) || n.author_id === req.user.id || req.query.traslado || req.query.evento).map(dto))
  }))
  // Datos para empezar una nota: paciente del traslado, lugar e insumos ya registrados.
  app.get('/notas-enfermeria/nueva', auth(ROLES), hx(async (req, res) => {
    const kind = req.query.tipo === 'traslado' ? 'traslado' : 'evento'
    const id = Number(req.query.id)
    if (!id) return fail(res, 'Indica el traslado o el evento', 400)
    if (kind === 'traslado') {
      const { data: t } = await supabase.from('vehicle_trips').select('id, code, started_at, vehicles(site_id), vehicle_transfers(*)').eq('id', id).maybeSingle()
      if (!t) return fail(res, 'Traslado no encontrado', 404)
      const x = Array.isArray(t.vehicle_transfers) ? t.vehicle_transfers[0] : t.vehicle_transfers
      // Nombre completo del traslado: con 3 palabras o menos, la primera es el nombre (Jeniffer Diaz Lopez);
      // con 4 o más, las dos primeras (María José Pérez Gómez).
      const parts = String(x?.patient_name || '').trim().split(/\s+/).filter(Boolean)
      const nNames = parts.length >= 4 ? 2 : 1
      return res.send({
        kind, attendedAt: t.started_at, place: x?.origin || '', receivingEntity: x?.destination || '', receivedBy: x?.receiving_professional || '', disposition: 'traslado_ips',
        patient: x ? { docType: x.document_type, docNumber: x.document, names: parts.slice(0, nNames).join(' '), surnames: parts.slice(nNames).join(' '), age: x.age_years, sex: x.sex, eps: x.eps, regimen: x.regime, phone: x.phone, contactName: x.companion_name, contactPhone: x.companion_phone } : {},
        reason: x?.diagnosis || '', diagnoses: x?.diagnosis ? [{ code: '', description: x.diagnosis }] : [], supplies: await sourceSupplies(kind, id)
      })
    }
    const { data: ev } = await supabase.from('gso_events').select('id, code, name, place, started_at').eq('id', id).maybeSingle()
    if (!ev) return fail(res, 'Evento no encontrado', 404)
    res.send({ kind, attendedAt: new Date().toISOString(), place: ev.place || '', patient: {}, supplies: await sourceSupplies(kind, id), disposition: 'manejo_sitio' })
  }))
  app.get('/notas-enfermeria/:id', auth(ROLES), hx(async (req, res) => res.send(dto(await load(req, req.params.id)))))
  app.post('/notas-enfermeria', auth(ROLES), hx(async (req, res) => {
    const b = req.body || {}
    const kind = b.kind === 'traslado' ? 'traslado' : 'evento'
    let siteId = null; let tripId = null; let eventId = null
    if (kind === 'traslado') {
      const { data: t } = await supabase.from('vehicle_trips').select('id, vehicles(site_id)').eq('id', Number(b.tripId)).maybeSingle()
      if (!t) return fail(res, 'Traslado no encontrado', 404)
      tripId = t.id; siteId = t.vehicles?.site_id ?? null
    } else {
      const { data: ev } = await supabase.from('gso_events').select('id, site_id').eq('id', Number(b.eventId)).maybeSingle()
      if (!ev) return fail(res, 'Evento no encontrado', 404)
      eventId = ev.id; siteId = ev.site_id
    }
    if (!(await canWrite(req.user, kind, tripId || eventId))) return fail(res, kind === 'traslado' ? 'La nota del traslado la hace el conductor o la tripulación (auxiliar, médico)' : 'La nota la hace el coordinador o el personal autorizado para la atención del evento', 403)
    if (siteId && !canAccessSite(req, siteId) && req.user.role === 'administrador') return fail(res, 'No tienes acceso a esa sede', 403)
    const row = rowOf(b)
    for (let attempt = 0; attempt < 4; attempt++) {
      const { data, error } = await supabase.from('nursing_notes').insert({ ...row, code: await nextCode(), kind, trip_id: tripId, event_id: eventId, site_id: siteId, author_id: req.user.id, created_by: req.user.id }).select('id').single()
      if (error?.code === '23505') continue
      if (error) throw error
      return res.status(201).send(dto(await load(req, data.id)))
    }
    fail(res, 'No se pudo asignar el consecutivo. Intenta de nuevo.', 409)
  }))
  app.put('/notas-enfermeria/:id', auth(ROLES), hx(async (req, res) => {
    const n = await load(req, req.params.id)
    if (n.status !== 'borrador') return fail(res, 'La nota ya está firmada: no se modifica (la historia clínica no se corrige, se adiciona con una nota nueva)', 409)
    if (n.author_id !== req.user.id && req.user.role !== 'administrador') return fail(res, 'Solo quien hizo la nota la puede modificar', 403)
    const { error } = await supabase.from('nursing_notes').update(rowOf(req.body || {})).eq('id', n.id)
    if (error) throw error
    res.send(dto(await load(req, n.id)))
  }))
  app.delete('/notas-enfermeria/:id', auth(ROLES), hx(async (req, res) => {
    const n = await load(req, req.params.id)
    if (n.status !== 'borrador') return fail(res, 'Una nota firmada no se elimina', 409)
    if (n.author_id !== req.user.id && req.user.role !== 'administrador') return fail(res, 'Solo quien hizo la nota la puede eliminar', 403)
    await supabase.from('nursing_notes').delete().eq('id', n.id)
    res.send({ ok: true })
  }))
  // Firma de quien atendió (con su firma digital registrada).
  app.post('/notas-enfermeria/:id/firmar', auth(ROLES), hx(async (req, res) => {
    const n = await load(req, req.params.id)
    if (n.status !== 'borrador') return fail(res, 'La nota ya está firmada', 409)
    if (n.author_id !== req.user.id) return fail(res, 'La nota la firma quien hizo la atención', 403)
    const { data: u } = await supabase.from('users').select('signature_url').eq('id', req.user.id).single()
    if (!u?.signature_url) return fail(res, 'No tienes firma digital: regístrala en "Mi firma digital"', 400)
    await supabase.from('nursing_notes').update({ status: 'firmada', author_signed_at: new Date().toISOString(), author_signature_url: u.signature_url }).eq('id', n.id)
    res.send(dto(await load(req, n.id)))
  }))
  // Visto bueno del director del área (o el administrador si no hay director asignado).
  app.post('/notas-enfermeria/:id/firmar-director', auth(ROLES), hx(async (req, res) => {
    const n = await load(req, req.params.id)
    if (n.status !== 'firmada') return fail(res, n.status === 'aprobada' ? 'La nota ya tiene la firma del director' : 'Primero la firma quien hizo la atención', 409)
    await directors().requireDirector(req, 'socorro_operaciones', null, async () => { if (req.user.role !== 'administrador') throw httpError(403, 'La firma el director de Gestión del riesgo o el administrador') })
    const { data: u } = await supabase.from('users').select('signature_url').eq('id', req.user.id).single()
    if (!u?.signature_url) return fail(res, 'No tienes firma digital: regístrala en "Mi firma digital"', 400)
    await supabase.from('nursing_notes').update({ status: 'aprobada', director_id: req.user.id, director_signed_at: new Date().toISOString(), director_signature_url: u.signature_url }).eq('id', n.id)
    res.send(dto(await load(req, n.id)))
  }))
  // Quién firma como director (para mostrarlo en la nota).
  app.get('/notas-enfermeria-director', auth(ROLES), hx(async (req, res) => res.send(await directors().directorFor('socorro_operaciones'))))
}
