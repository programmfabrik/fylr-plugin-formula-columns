// Task module "run_formulas": runs the formulas on a copy of each object. An
// object with a changed value is answered unchanged, its save runs db_pre_save.
const lib = require('../lib/js/lib.js')

let info
let access_token
// the formulas see it, like in db_pre_save
const log = []

// stdout is the answer to fylr, one JSON object per line
console.log = console.info = console.error

function out(line) {
	process.stdout.write(JSON.stringify(line) + "\n")
}

// canonical serializes a value with sorted keys and every kind of empty as
// null, so that what fylr stores for a formula result compares equal to it.
function canonical(v) {
	if (v === undefined || v === null || v === "") {
		return "null"
	}
	if (Array.isArray(v)) {
		return v.length ? "[" + v.map(canonical).join(",") + "]" : "null"
	}
	if (typeof v === "object") {
		const keys = Object.keys(v).sort().filter((k) => canonical(v[k]) !== "null")
		return keys.length ? "{" + keys.map((k) => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}" : "null"
	}
	return JSON.stringify(v)
}

// emptyValue is how db_pre_save gets an empty field
function emptyValue(col) {
	if (col.name.startsWith("_nested:") || col.name.startsWith("_reverse_nested:")) {
		return []
	}
	switch (col.type) {
		case "text":
		case "text_oneline":
		case "string":
			return ""
		case "text_l10n":
		case "text_l10n_oneline":
			return {}
		case "eas":
			return []
		case "link":
			return {}
	}
	return null
}

// visibleFields: the columns a mask renders (fylr's Field.IsApiVisible), the
// only ones whose stored value the search shows.
function visibleFields(fields) {
	const node = { cols: new Set(), nested: {} }
	for (const f of fields || []) {
		if (f.edit?.mode == "off" && !f.output?.detail && !f.output?.text && !f.output?.table) {
			continue
		}
		if (f.kind == "linked-table") {
			const name = "_nested:" + f.other_table_name_hint
			node.cols.add(name)
			node.nested[name] = visibleFields(f.mask?.fields)
		} else if (f.column_name_hint) {
			node.cols.add(f.column_name_hint)
		}
	}
	return node
}

// fillEmpty adds the fields the search leaves out: empty ones and the ones
// outside the mask of the object.
function fillEmpty(mask, rec) {
	for (const col of mask._columns) {
		if (!(col.name in rec)) {
			rec[col.name] = emptyValue(col)
		}
	}
}

// vis is null when every column is visible
async function updateObj(mask, vis, objNew, objCurr, dataPath, dataPathCurr, path, res) {
	const dataPath2 = dataPath.concat([objNew])
	const dataPathCurr2 = dataPathCurr.concat([objCurr])
	for (const col of mask._columns) {
		const settings = col.custom_settings?.["formula-columns"]
		const colPath = path ? `${path}.${col.name}` : col.name
		if (settings?.script && !settings.disabled) {
			try {
				if (!settings.func) {
					eval("settings.func = async function(objNew, objCurr, dataPath, dataPathCurr) {" + settings.script + ";}")
				}
				const value = await settings.func(objNew, objCurr, dataPath, dataPathCurr)
				objNew[col.name] = value
				if ((!vis || vis.cols.has(col.name)) && canonical(value) !== canonical(objCurr?.[col.name])) {
					res.changed.push(colPath)
				}
				if (settings.debug) {
					out({ level: "debug", msg: `obj #${res.sid}: ${colPath} = ${JSON.stringify(value)}` })
				}
			} catch (e) {
				res.errors.push(`${colPath}: ${e}`)
			}
		}
		if (col.kind == "link" || col.kind == "reverse_link") {
			const rows = objNew[col.name]
			if (!rows?.length) {
				continue
			}
			const subMask = col.is_hierarchical ? mask : col._mask
			if (!subMask) {
				continue
			}
			const subVis = !vis ? null : col.is_hierarchical ? vis : (vis.nested[col.name] || { cols: new Set(), nested: {} })
			for (let i = 0; i < rows.length; i++) {
				const rowCurr = objCurr?.[col.name]?.[i]
				fillEmpty(subMask, rows[i])
				if (rowCurr) {
					fillEmpty(subMask, rowCurr)
				}
				await updateObj(subMask, subVis, rows[i], rowCurr, dataPath2, dataPathCurr2, `${colPath}[${i}]`, res)
			}
		}
	}
}

async function runObject(schema, visible, obj) {
	const ot = obj._objecttype
	const res = { sid: obj._system_object_id, changed: [], errors: [] }
	const mask = schema[ot]
	log.length = 0
	if (!mask) {
		return res
	}
	const work = structuredClone(obj)
	fillEmpty(mask, work[ot])
	const curr = structuredClone(work)
	await updateObj(mask, visible[obj._mask] || null, work[ot], curr[ot], [work], [curr], "", res)
	return res
}

async function main() {
	const input = JSON.parse(await new Promise((resolve, reject) => {
		let data = ""
		process.stdin.setEncoding("utf8")
		process.stdin.on("data", (d) => data += d)
		process.stdin.on("end", () => resolve(data))
		process.stdin.on("error", reject)
	}))
	info = input.info
	access_token = info.api_user_access_token
	lib.installApiSearchBySIDs(info, () => access_token)

	let schema
	const visible = {}
	try {
		schema = await lib.getSchema(info)
		const masks = await lib.reqURL(info.api_url + "/api/v1/mask/CURRENT?format=json&access_token=" + info.api_user_access_token)
		for (const m of masks.masks) {
			visible[m.name] = visibleFields(m.fields)
		}
	} catch (e) {
		out({ error: `unable to load the datamodel: ${JSON.stringify(e)}` })
		process.exit(1)
	}

	for (const obj of input.objects) {
		const res = await runObject(schema, visible, obj)
		if (res.errors.length) {
			out({ _system_object_id: res.sid, status: "error", msg: "formula failed: " + res.errors.join("; ") })
			continue
		}
		if (!res.changed.length) {
			out({ _system_object_id: res.sid })
			continue
		}
		out({ _system_object_id: res.sid, object: obj, msg: "changed: " + res.changed.join(", ") })
	}
}

main().catch((e) => {
	out({ error: `formula columns: ${e?.stack || e}` })
	process.exit(1)
})
