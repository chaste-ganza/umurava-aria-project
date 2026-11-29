import { Router } from 'express';
import { CandidatesController } from './candidates.controller';
import { validate } from '../../middleware/validate';
import { auth, authAllowQueryToken } from '../../middleware/auth';
import { upload } from '../../middleware/upload';
import { createCandidateDto, updateCandidateDto } from './candidates.dto';

const router = Router();
const controller = new CandidatesController();

// CV links are opened directly by the browser (no Authorization header), so this one route
// also accepts ?token=. It is registered before the header-only auth below.
router.get('/:id/document', authAllowQueryToken, controller.document);

router.use(auth);

router.post('/', validate(createCandidateDto), controller.create);
router.get('/', controller.findAll);
router.get('/search', controller.search);
router.get('/:id', controller.findOne);
router.patch('/:id', validate(updateCandidateDto), controller.update);
router.delete('/:id', controller.remove);

router.post('/ingest/pdf', upload.array('resumes', 50), controller.ingestPDFs);
router.post('/ingest/csv', upload.single('file'), controller.ingestCSV);

export default router;
