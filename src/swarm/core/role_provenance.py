"""Non-authoritative transcript linkage projection; canonical relation lives in Django."""
def project_provenance(item,out):
    """Display metadata only; the authoritative relationship is the turn FK."""
    from swarm.core.speaker_attribution import normalize_id
    key=item.get("role_pipeline_turn_id")
    if isinstance(key,str) and 0<len(key)<=255:
        out["role_pipeline_turn_id"]=key
        producer=normalize_id(item.get("role_pipeline_main_producer"))
        if producer:
            out["role_pipeline_main_producer"]=producer[:255]
