import HysFilePreview from './HysFilePreview'
import { fetchClientDocumentBlob } from '../services/documentService'

function loadDocument(record) {
  return fetchClientDocumentBlob({ documentId: record.documentId, versionId: record.versionId })
}

export default function DocumentFilePreview({ record, onClose }) {
  return <HysFilePreview record={record} onClose={onClose} loadFile={loadDocument}
    errorMessage="No se pudo mostrar la vista previa. Podés descargar el archivo original desde la ficha." />
}
