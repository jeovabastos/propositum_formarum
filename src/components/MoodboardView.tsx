import React, { useRef, useState, useEffect, useCallback } from 'react';
import { open } from '@tauri-apps/plugin-dialog';
import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { useCatalogo } from '../context/CatalogoContext';
import { MyVirtualGrid } from './MyVirtualGrid';
import { Toolbar } from './Toolbar';
import { SidebarLeft } from './SidebarLeft';
import { AsideRight } from './AsideRight';

// ---------------------------------------------------------------------------
// Tipos
// ---------------------------------------------------------------------------

interface MipmapPaths {
    original: string;
    mid: string;
    thumb: string;
}

type NivelMipmap = 'thumb' | 'mid' | 'original';

interface Camera {
    x: number;
    y: number;
    zoom: number;
}

interface Ponto {
    x: number;
    y: number;
}

interface BaseItem {
    id: string;
    x: number;
    y: number;
    width: number;
    height: number;
}

interface MoodboardBanco {
    id: number;
    name: string;
    x_camera: number;
    y_camera: number;
    zoom_camera: number;
    created_at: string;
    updated_at: string;
}

interface ItemImage extends BaseItem {
    unique_type: 'image';
    properties: {
        id_image_catalog: number;
    };
    mipmaps?: Record<NivelMipmap, HTMLImageElement | null>;
    paths?: MipmapPaths;
}

interface ItemDrawing extends BaseItem {
    unique_type: 'drawing';
    properties: {
        path_string: string;
        color: string;
        thickness: number;
        width_original?: number;
        height_original?: number;
    };
    pathObjeto?: Path2D;
}

type MoodboardItem = ItemImage | ItemDrawing;

type ItemParaSalvar = Omit<ItemImage, 'mipmaps' | 'paths'> | Omit<ItemDrawing, 'pathObjeto'>;

interface SalvarMoodboardDTO {
    id: number | null;
    name: string;
    x_camera: number;
    y_camera: number;
    zoom_camera: number;
    items: ItemParaSalvar[];
}

type Acao = 'none' | 'drag' | 'resize' | 'drawing' | 'erasing' | 'pan';

interface InicioDeAcao {
    x: number;
    y: number;
    itemX?: number;
    itemY?: number;
    itemW?: number;
    itemH?: number;
}

// ---------------------------------------------------------------------------
// Constantes
// ---------------------------------------------------------------------------

const ZOOM_MIN = 0.1;
const ZOOM_MAX = 5;

// Tamanho do item na tela (px) a partir do qual cada nível passa a ser usado.
const LIMITE_THUMB = 300;
const LIMITE_MID = 1200;

// Histerese: só descarta um nível bem abaixo do limite em que ele é carregado,
// para não ficar carregando/descarregando quando o zoom oscila perto do limite.
const SOLTAR_ORIGINAL_ABAIXO = 900;
const SOLTAR_MID_ABAIXO = 200;

const CONCORRENCIA_CAMINHOS = 4;

// ---------------------------------------------------------------------------
// Helpers fora do componente
// ---------------------------------------------------------------------------

const imagemPronta = (img: HTMLImageElement | null | undefined): img is HTMLImageElement =>
    !!img && img.complete && img.naturalWidth > 0;

/** Cria (uma vez) a <img> do nível pedido. Redesenha quando ela terminar de carregar. */
function garantirNivel(
    item: ItemImage,
    nivel: NivelMipmap,
    aoCarregar: () => void
): HTMLImageElement | null {
    if (!item.paths || !item.mipmaps) return null;

    let img = item.mipmaps[nivel];
    if (!img) {
        img = new Image();
        // crossOrigin não é necessário: só desenhamos no canvas, não lemos pixels.
        img.onload = aoCarregar;
        img.src = convertFileSrc(item.paths[nivel]);
        item.mipmaps[nivel] = img;
    }
    return img;
}

/** Solta a referência da imagem decodificada para o navegador poder liberar a RAM. */
function liberarNivel(item: ItemImage, nivel: NivelMipmap) {
    const img = item.mipmaps?.[nivel];
    if (!img || !item.mipmaps) return;
    img.onload = null;
    img.src = ''; // cancela download pendente
    item.mipmaps[nivel] = null;
}

const dentroDoItem = (item: BaseItem, lx: number, ly: number) =>
    lx >= item.x && lx <= item.x + item.width && ly >= item.y && ly <= item.y + item.height;

const novoId = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

// ---------------------------------------------------------------------------
// Componente
// ---------------------------------------------------------------------------

export const MoodboardView: React.FC = () => {
    const canvasRef = useRef<HTMLCanvasElement>(null);

    // ---- Estado "quente" (muda a cada mousemove): fica em refs, sem re-render do React ----
    const itemsRef = useRef<MoodboardItem[]>([]);
    const cameraRef = useRef<Camera>({
        x: window.innerWidth / 2,
        y: window.innerHeight / 2,
        zoom: 1,
    });
    const selectedIdRef = useRef<string | null>(null);
    const actionRef = useRef<Acao>('none');
    const pontosRef = useRef<Ponto[]>([]);
    const startRef = useRef<InicioDeAcao>({ x: 0, y: 0 });
    const rafRef = useRef(0);
    const desenharRef = useRef<() => void>(() => {});

    // ---- Estado de interface (muda raramente) ----
    const [itemsVersion, setItemsVersion] = useState(0); // só muda quando itens são adicionados/removidos
    const [zoomPct, setZoomPct] = useState(100);
    const [moodboardActiveId, setMoodboardActiveId] = useState<number | null>(null);
    const [drawingMode, setDrawingMode] = useState(false);
    const [eraserMode, setEraserMode] = useState(false);
    const [moodboardName, setMoodboardName] = useState('My Moodboard');
    const [moodboardList, setMoodboardList] = useState<MoodboardBanco[]>();
    const [importMultipleImages, setImportMultipleImages] = useState(false);
    const [showGrid, setShowGrid] = useState(true);
    const [showMenu, setShowMenu] = useState(false);

    const {
        setMoodboardActive,
        selectedImagesIds,
        setMultiselectionMode,
        setPage,
        setSelectedImagesIds,
    } = useCatalogo();

    // Espelhos em ref dos modos, para os handlers globais lerem o valor atual.
    const drawingModeRef = useRef(drawingMode);
    const eraserModeRef = useRef(eraserMode);
    drawingModeRef.current = drawingMode;
    eraserModeRef.current = eraserMode;

    // ------------------------------------------------------------------
    // Render: no máximo 1 desenho por frame
    // ------------------------------------------------------------------

    const pedirRender = useCallback(() => {
        if (rafRef.current) return;
        rafRef.current = requestAnimationFrame(() => {
            rafRef.current = 0;
            desenharRef.current();
        });
    }, []);

    const desenhar = () => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        const camera = cameraRef.current;
        const items = itemsRef.current;
        const selectedId = selectedIdRef.current;

        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.fillStyle = '#121212';
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        // Grade de fundo
        const gridSize = 20 * camera.zoom;
        const ox = camera.x % gridSize;
        const oy = camera.y % gridSize;

        ctx.strokeStyle = 'rgba(255, 255, 255, 0.03)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (let x = ox; x < canvas.width; x += gridSize) {
            ctx.moveTo(x, 0);
            ctx.lineTo(x, canvas.height);
        }
        for (let y = oy; y < canvas.height; y += gridSize) {
            ctx.moveTo(0, y);
            ctx.lineTo(canvas.width, y);
        }
        ctx.stroke();

        ctx.save();
        ctx.translate(camera.x, camera.y);
        ctx.scale(camera.zoom, camera.zoom);

        // Limites visíveis (coordenadas lógicas) para culling
        const limiteEsquerdo = -camera.x / camera.zoom;
        const limiteDireito = (canvas.width - camera.x) / camera.zoom;
        const limiteTopo = -camera.y / camera.zoom;
        const limiteBaixo = (canvas.height - camera.y) / camera.zoom;

        // Folga de 1 viewport para descartar mipmaps (evita recarregar ao mexer um pouco)
        const margemX = canvas.width / camera.zoom;
        const margemY = canvas.height / camera.zoom;

        // ----- Imagens -----
        for (const item of items) {
            if (item.unique_type !== 'image' || !item.mipmaps || !item.paths) continue;

            const visivel =
                item.x + item.width >= limiteEsquerdo &&
                item.x <= limiteDireito &&
                item.y + item.height >= limiteTopo &&
                item.y <= limiteBaixo;

            if (!visivel) {
                const longe =
                    item.x + item.width < limiteEsquerdo - margemX ||
                    item.x > limiteDireito + margemX ||
                    item.y + item.height < limiteTopo - margemY ||
                    item.y > limiteBaixo + margemY;

                if (longe) {
                    liberarNivel(item, 'mid');
                    liberarNivel(item, 'original');
                }
                continue;
            }

            const tamanhoNaTela = item.width * camera.zoom;
            const alvo: NivelMipmap =
                tamanhoNaTela < LIMITE_THUMB ? 'thumb' : tamanhoNaTela < LIMITE_MID ? 'mid' : 'original';

            // A thumb sempre existe (é o fallback); o nível-alvo é carregado sob demanda.
            garantirNivel(item, 'thumb', pedirRender);
            if (alvo !== 'thumb') garantirNivel(item, alvo, pedirRender);

            // Descarta níveis que não são mais necessários
            if (tamanhoNaTela < SOLTAR_ORIGINAL_ABAIXO) liberarNivel(item, 'original');
            if (tamanhoNaTela < SOLTAR_MID_ABAIXO) liberarNivel(item, 'mid');

            // Melhor resolução já pronta, em cascata: original -> mid -> thumb
            const ordem: NivelMipmap[] =
                alvo === 'original' ? ['original', 'mid', 'thumb'] : alvo === 'mid' ? ['mid', 'thumb'] : ['thumb'];
            const imagem = ordem.map((n) => item.mipmaps![n]).find(imagemPronta);

            if (imagem) {
                ctx.drawImage(imagem, item.x, item.y, item.width, item.height);
            }

            if (item.id === selectedId) {
                ctx.strokeStyle = '#007bff';
                ctx.lineWidth = 2 / camera.zoom;
                ctx.strokeRect(item.x, item.y, item.width, item.height);
            }
        }

        // ----- Desenhos (sempre por cima das imagens) -----
        for (const item of items) {
            if (item.unique_type !== 'drawing') continue;

            const visivel =
                item.x + item.width >= limiteEsquerdo &&
                item.x <= limiteDireito &&
                item.y + item.height >= limiteTopo &&
                item.y <= limiteBaixo;
            if (!visivel) continue;

            ctx.save();
            ctx.translate(item.x, item.y);

            const escalaX = item.width / (item.properties.width_original || item.width);
            const escalaY = item.height / (item.properties.height_original || item.height);
            ctx.scale(escalaX, escalaY);

            ctx.strokeStyle = item.properties.color || '#ffffff';
            ctx.lineWidth = (item.properties.thickness || 2.5) / camera.zoom;
            ctx.lineCap = 'round';
            ctx.lineJoin = 'round';

            if (item.pathObjeto) ctx.stroke(item.pathObjeto);
            ctx.restore();

            if (item.id === selectedId) {
                ctx.strokeStyle = '#007bff';
                ctx.lineWidth = 2 / camera.zoom;
                ctx.strokeRect(item.x, item.y, item.width, item.height);
            }
        }

        // ----- Rascunho do traço em andamento -----
        const pontos = pontosRef.current;
        if (actionRef.current === 'drawing' && pontos.length > 0) {
            ctx.save();
            ctx.strokeStyle = '#007bff';
            ctx.lineWidth = 2.5 / camera.zoom;
            ctx.lineCap = 'round';
            ctx.lineJoin = 'round';
            ctx.beginPath();
            pontos.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
            ctx.stroke();
            ctx.restore();
        }

        ctx.restore();
    };
    // Sempre aponta para a versão mais recente (só lê refs, então é seguro).
    desenharRef.current = desenhar;

    // ------------------------------------------------------------------
    // Mudanças estruturais na lista de itens
    // ------------------------------------------------------------------

    const adicionarItens = (novos: MoodboardItem[]) => {
        itemsRef.current = [...itemsRef.current, ...novos];
        setItemsVersion((v) => v + 1);
        pedirRender();
    };

    const substituirItens = (lista: MoodboardItem[]) => {
        itemsRef.current = lista;
        selectedIdRef.current = null;
        setItemsVersion((v) => v + 1);
        pedirRender();
    };

    const definirAcao = (acao: Acao) => {
        actionRef.current = acao;
        if (canvasRef.current) {
            canvasRef.current.style.cursor = acao === 'pan' ? 'grabbing' : 'default';
        }
    };

    // Reseta seleção do catálogo só quando itens entram/saem (não a cada frame de arraste).
    const handleResetStates = () => {
        setSelectedImagesIds([]);
        setMultiselectionMode(false);
        setImportMultipleImages(false);
    };

    useEffect(() => {
        handleResetStates();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [itemsVersion]);

    // ------------------------------------------------------------------
    // Banco de dados
    // ------------------------------------------------------------------

    const listarMoodboards = async () => {
        try {
            const existentes = await invoke<MoodboardBanco[]>('list_moodboards');
            setMoodboardList(existentes);
        } catch (error) {
            alert(error);
        }
    };

    const salvarMoodboard = async () => {
        try {
            const itensLimpos: ItemParaSalvar[] = itemsRef.current.map((item) => {
                if (item.unique_type === 'image') {
                    const { mipmaps, paths, ...resto } = item;
                    return resto;
                }
                const { pathObjeto, ...resto } = item;
                return resto;
            });

            const camera = cameraRef.current;
            const dto: SalvarMoodboardDTO = {
                id: moodboardActiveId,
                name: moodboardName,
                x_camera: camera.x,
                y_camera: camera.y,
                zoom_camera: camera.zoom,
                items: itensLimpos,
            };

            const novoIdBanco = await invoke<number>('save_moodboard', { dto });
            setMoodboardActiveId(novoIdBanco);
            listarMoodboards();
            alert('Moodboard salvo com sucesso!');
        } catch (error) {
            console.error('Erro ao salvar moodboard:', error);
            alert('Erro ao salvar: ' + error);
        }
    };

    // O atalho Ctrl+S é registrado uma única vez, mas sempre chama a versão atual.
    const salvarRef = useRef(salvarMoodboard);
    salvarRef.current = salvarMoodboard;

    /** Busca os caminhos dos mipmaps com concorrência limitada (evita picos de RAM no Rust). */
    const carregarCaminhosDosItens = async (itens: ItemImage[]) => {
        const fila = [...itens];

        const worker = async () => {
            while (fila.length > 0) {
                const item = fila.shift()!;
                try {
                    const paths = await invoke<MipmapPaths>('search_image_paths', {
                        id: item.properties.id_image_catalog,
                    });
                    item.paths = paths;
                    item.mipmaps = { thumb: null, mid: null, original: null };
                    pedirRender(); // cada imagem aparece assim que fica pronta
                } catch (err) {
                    console.error(`Erro ao processar mipmaps para o item ${item.id}:`, err);
                }
            }
        };

        await Promise.all(Array.from({ length: CONCORRENCIA_CAMINHOS }, worker));
    };

    const abrirMoodboard = async (id: number) => {
        try {
            const [moodboard, itensDoBanco] = await invoke<[MoodboardBanco, MoodboardItem[]]>(
                'get_moodboard_with_items',
                { id }
            );

            setMoodboardName(moodboard.name);
            setMoodboardActiveId(moodboard.id);
            cameraRef.current = {
                x: moodboard.x_camera,
                y: moodboard.y_camera,
                zoom: moodboard.zoom_camera,
            };
            setZoomPct(Math.round(moodboard.zoom_camera * 100));

            const itens: MoodboardItem[] = itensDoBanco.map((item) =>
                item.unique_type === 'drawing'
                    ? { ...item, pathObjeto: new Path2D(item.properties.path_string) }
                    : item
            );

            substituirItens(itens);

            const imagens = itens.filter((i): i is ItemImage => i.unique_type === 'image');
            if (imagens.length > 0) carregarCaminhosDosItens(imagens);
        } catch (error) {
            console.error('Erro ao abrir moodboard:', error);
            alert('Erro ao abrir: ' + error);
        }
    };

    const deletarMoodboard = async (id: number) => {
        try {
            await invoke('delete_moodboard', { id });
            listarMoodboards();
            substituirItens([]);
            setMoodboardName('');
            setMoodboardActiveId(null);
        } catch (error) {
            alert('erro ao deletar moodboard');
        }
    };

    const novoMoodboard = () => {
        substituirItens([]);
        setMoodboardName('');
        setMoodboardActiveId(null);
    };

    useEffect(() => {
        listarMoodboards();
    }, []);

    // ------------------------------------------------------------------
    // Importação de imagens
    // ------------------------------------------------------------------

    /**
     * Cria um item de imagem a partir do id do catálogo. As proporções vêm da
     * thumb (poucos KB), então a imagem original nunca é carregada aqui.
     */
    const criarItemImagem = async (
        id: number,
        offset: number,
        cam: Camera
    ): Promise<ItemImage | null> => {
        try {
            const paths = await invoke<MipmapPaths>('search_image_paths', { id });

            const thumbImg = new Image();
            thumbImg.src = convertFileSrc(paths.thumb);

            return await new Promise<ItemImage | null>((resolve) => {
                thumbImg.onload = () => {
                    const width = 320;
                    const height = width * (thumbImg.naturalHeight / thumbImg.naturalWidth);

                    const cx = (-cam.x + window.innerWidth / 2 - width / 2 + offset) / cam.zoom;
                    const cy = (-cam.y + window.innerHeight / 2 - height / 2 + offset) / cam.zoom;

                    resolve({
                        id: novoId(),
                        unique_type: 'image',
                        x: cx,
                        y: cy,
                        width,
                        height,
                        properties: { id_image_catalog: id },
                        paths,
                        mipmaps: { thumb: thumbImg, mid: null, original: null },
                    });
                };
                thumbImg.onerror = () => resolve(null);
            });
        } catch (error) {
            console.error(`Erro ao importar imagem ${id}:`, error);
            return null;
        }
    };

    const importarImagem = async () => {
        const file = await open({
            filters: [{ name: 'Imagens', extensions: ['jpg', 'jpeg', 'png', 'gif', 'webp'] }],
        });
        if (!file || typeof file !== 'string') return;

        const nomeArquivo = file.split('\\').pop() || file.split('/').pop() || 'imagem';

        try {
            const idImagemBanco = await invoke<number>('get_or_create_image', {
                path: file,
                name: nomeArquivo,
            });

            const item = await criarItemImagem(idImagemBanco, 0, { ...cameraRef.current });
            if (item) adicionarItens([item]);
        } catch (error) {
            console.error('Erro ao obter/criar imagem:', error);
            alert('Erro: ' + error);
        }
    };

    const handleImportSelectedImages = async () => {
        const idsToImport = [...selectedImagesIds];

        if (idsToImport.length === 0) {
            alert('Nenhuma imagem selecionada!');
            return;
        }

        const cameraSnapshot = { ...cameraRef.current };

        const resultados = await Promise.all(
            idsToImport.map((idStr, index) => criarItemImagem(Number(idStr), index * 40, cameraSnapshot))
        );

        const novos = resultados.filter((item): item is ItemImage => item !== null);
        if (novos.length > 0) adicionarItens(novos);
    };

    // ------------------------------------------------------------------
    // Interação com o canvas
    // ------------------------------------------------------------------

    const paraCoordenadasLogicas = (clientX: number, clientY: number): Ponto => {
        const cam = cameraRef.current;
        return { x: (clientX - cam.x) / cam.zoom, y: (clientY - cam.y) / cam.zoom };
    };

    const colideComDesenho = (px: number, py: number, d: ItemDrawing) => {
        const tolerancia = 8 / cameraRef.current.zoom;
        return (
            px >= d.x - tolerancia &&
            px <= d.x + d.width + tolerancia &&
            py >= d.y - tolerancia &&
            py <= d.y + d.height + tolerancia
        );
    };

    const apagarDesenhosEm = (px: number, py: number) => {
        const antes = itemsRef.current.length;
        itemsRef.current = itemsRef.current.filter(
            (i) => i.unique_type !== 'drawing' || !colideComDesenho(px, py, i)
        );
        if (itemsRef.current.length !== antes) {
            setItemsVersion((v) => v + 1);
            pedirRender();
        }
    };

    const finalizarTraco = () => {
        const pts = pontosRef.current;
        if (pts.length > 1) {
            let minX = Infinity,
                minY = Infinity,
                maxX = -Infinity,
                maxY = -Infinity;
            for (const p of pts) {
                if (p.x < minX) minX = p.x;
                if (p.x > maxX) maxX = p.x;
                if (p.y < minY) minY = p.y;
                if (p.y > maxY) maxY = p.y;
            }

            const largura = maxX - minX;
            const altura = maxY - minY;

            // Path relativo ao canto (minX, minY), suavizado com curvas quadráticas
            let svgPath = `M ${pts[0].x - minX} ${pts[0].y - minY} `;

            if (pts.length < 3) {
                for (let i = 1; i < pts.length; i++) {
                    svgPath += `L ${pts[i].x - minX} ${pts[i].y - minY} `;
                }
            } else {
                for (let i = 1; i < pts.length - 1; i++) {
                    const xc = (pts[i].x + pts[i + 1].x) / 2;
                    const yc = (pts[i].y + pts[i + 1].y) / 2;
                    svgPath += `Q ${pts[i].x - minX} ${pts[i].y - minY} ${xc - minX} ${yc - minY} `;
                }
                const ultimo = pts[pts.length - 1];
                svgPath += `L ${ultimo.x - minX} ${ultimo.y - minY}`;
            }

            const novoDesenho: ItemDrawing = {
                id: novoId(),
                unique_type: 'drawing',
                x: minX,
                y: minY,
                width: largura > 0 ? largura : 2,
                height: altura > 0 ? altura : 2,
                properties: {
                    path_string: svgPath,
                    color: '#ff0000',
                    thickness: 2.5,
                    width_original: largura,
                    height_original: altura,
                },
                pathObjeto: new Path2D(svgPath),
            };

            adicionarItens([novoDesenho]);
        }

        pontosRef.current = [];
    };

    const handleCanvasMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
        const pos = paraCoordenadasLogicas(e.clientX, e.clientY);
        const items = itemsRef.current;

        // Botão do meio: pan
        if (e.button === 1) {
            e.preventDefault();
            selectedIdRef.current = null;
            definirAcao('pan');
            startRef.current = { x: e.clientX, y: e.clientY };
            pedirRender();
            return;
        }

        if (eraserModeRef.current) {
            definirAcao('erasing');
            apagarDesenhosEm(pos.x, pos.y);
            return;
        }

        if (drawingModeRef.current) {
            definirAcao('drawing');
            pontosRef.current = [pos];
            return;
        }

        // Alça de redimensionamento do item selecionado (canto inferior direito)
        if (selectedIdRef.current !== null && e.button === 0) {
            const item = items.find((i) => i.id === selectedIdRef.current);
            if (item) {
                const h = 8 / cameraRef.current.zoom;
                if (
                    pos.x >= item.x + item.width - h &&
                    pos.x <= item.x + item.width + h &&
                    pos.y >= item.y + item.height - h &&
                    pos.y <= item.y + item.height + h
                ) {
                    definirAcao('resize');
                    startRef.current = {
                        x: e.clientX,
                        y: e.clientY,
                        itemX: item.x,
                        itemY: item.y,
                        itemW: item.width,
                        itemH: item.height,
                    };
                    return;
                }
            }
        }

        // Hit-test: imagens têm prioridade sobre desenhos (mesmo comportamento de antes)
        const reverso = items.slice().reverse();
        const clicado =
            reverso.find((i) => i.unique_type === 'image' && dentroDoItem(i, pos.x, pos.y)) ??
            reverso.find((i) => i.unique_type === 'drawing' && dentroDoItem(i, pos.x, pos.y));

        if (clicado) {
            selectedIdRef.current = clicado.id;
            definirAcao('drag');
            startRef.current = {
                x: e.clientX,
                y: e.clientY,
                itemX: clicado.x,
                itemY: clicado.y,
                itemW: clicado.width,
                itemH: clicado.height,
            };
            pedirRender();
            return;
        }

        selectedIdRef.current = null;
        definirAcao('pan');
        startRef.current = { x: e.clientX, y: e.clientY };
        pedirRender();
    };

    // Listeners globais registrados UMA vez (leem tudo por refs).
    useEffect(() => {
        const aoMoverMouse = (e: MouseEvent) => {
            const acao = actionRef.current;
            if (acao === 'none') return;

            const cam = cameraRef.current;

            if (acao === 'pan') {
                cameraRef.current = {
                    ...cam,
                    x: cam.x + (e.clientX - startRef.current.x),
                    y: cam.y + (e.clientY - startRef.current.y),
                };
                startRef.current = { x: e.clientX, y: e.clientY };
                pedirRender();
                return;
            }

            if (acao === 'drag' || acao === 'resize') {
                const item = itemsRef.current.find((i) => i.id === selectedIdRef.current);
                if (!item) return;

                const dx = (e.clientX - startRef.current.x) / cam.zoom;
                const dy = (e.clientY - startRef.current.y) / cam.zoom;
                const s = startRef.current;

                if (acao === 'drag') {
                    item.x = (s.itemX ?? item.x) + dx;
                    item.y = (s.itemY ?? item.y) + dy;
                } else {
                    const larguraInicial = s.itemW ?? item.width;
                    const alturaInicial = s.itemH ?? item.height;
                    const proporcao = larguraInicial / alturaInicial;
                    const novaLargura = Math.max(100, larguraInicial + dx);
                    item.width = novaLargura;
                    item.height = novaLargura / proporcao;
                }
                pedirRender();
                return;
            }

            const pos = paraCoordenadasLogicas(e.clientX, e.clientY);

            if (acao === 'erasing' && eraserModeRef.current) {
                apagarDesenhosEm(pos.x, pos.y);
                return;
            }

            if (acao === 'drawing' && drawingModeRef.current) {
                pontosRef.current.push(pos);
                pedirRender();
            }
        };

        const aoSoltarMouse = () => {
            if (actionRef.current === 'none') return;
            if (actionRef.current === 'drawing') finalizarTraco();
            definirAcao('none');
            pedirRender();
        };

        window.addEventListener('mousemove', aoMoverMouse);
        window.addEventListener('mouseup', aoSoltarMouse);
        return () => {
            window.removeEventListener('mousemove', aoMoverMouse);
            window.removeEventListener('mouseup', aoSoltarMouse);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Zoom com Ctrl + roda do mouse (registrado uma vez)
    useEffect(() => {
        const aoRodar = (e: WheelEvent) => {
            if (!e.ctrlKey) return;
            e.preventDefault();

            const cam = cameraRef.current;
            const fator = e.deltaY > 0 ? 0.9 : 1.1;
            const novoZoom = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, cam.zoom * fator));
            const dz = novoZoom / cam.zoom;

            cameraRef.current = {
                x: e.clientX - (e.clientX - cam.x) * dz,
                y: e.clientY - (e.clientY - cam.y) * dz,
                zoom: novoZoom,
            };
            setZoomPct(Math.round(novoZoom * 100));
            pedirRender();
        };

        window.addEventListener('wheel', aoRodar, { passive: false });
        return () => window.removeEventListener('wheel', aoRodar);
    }, [pedirRender]);

    // Atalhos: Ctrl+S salva, Tab alterna o menu (registrado uma vez)
    useEffect(() => {
        const aoPressionar = (e: KeyboardEvent) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 's') {
                e.preventDefault();
                salvarRef.current();
            }
            if (e.key === 'Tab') {
                e.preventDefault();
                setShowMenu((prev) => !prev);
            }
        };

        window.addEventListener('keydown', aoPressionar);
        return () => window.removeEventListener('keydown', aoPressionar);
    }, []);

    // Redimensionamento da janela
    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) return;

        const redimensionar = () => {
            canvas.width = window.innerWidth;
            canvas.height = window.innerHeight;
            desenharRef.current(); // atribuir width limpa o canvas: desenha na hora
        };

        redimensionar();
        window.addEventListener('resize', redimensionar);
        return () => {
            window.removeEventListener('resize', redimensionar);
            if (rafRef.current) cancelAnimationFrame(rafRef.current);
        };
    }, []);

    // ------------------------------------------------------------------
    // JSX
    // ------------------------------------------------------------------

    return (
        <div
            style={{
                width: '100vw',
                height: '100vh',
                margin: 0,
                padding: 0,
                overflow: 'hidden',
                position: 'relative',
                background: '#121212',
            }}
        >
            {/* área desenhável / editável */}
            <canvas
                ref={canvasRef}
                onMouseDown={handleCanvasMouseDown}
                style={{ display: 'block', position: 'absolute', top: 0, left: 0, zIndex: 1 }}
            />

            {/* menu de opções */}
            {!showMenu && (
                <div>
                    <div className="moodboard_menu">
                        <div>Zoom Quadro: {zoomPct}%</div>

                        <button
                            onClick={() => {
                                setMoodboardActive(false);
                                setMultiselectionMode(false);
                                setPage(0);
                            }}
                        >
                            Exit
                        </button>

                        <nav>
                            <h2>Moodboards existentes:</h2>
                            {moodboardList && moodboardList.length > 0 ? (
                                moodboardList.map((item) => (
                                    <div className="saved_moodboard" key={item.id}>
                                        <p onClick={() => abrirMoodboard(Number(item.id))}>{item.name}</p>
                                        <button onClick={() => deletarMoodboard(item.id)}>delete</button>
                                    </div>
                                ))
                            ) : (
                                <p>No moodboards saved</p>
                            )}
                        </nav>

                        <div style={{ marginBottom: 12 }}>
                            <label style={{ display: 'block', marginBottom: 4, fontSize: 12 }}>
                                Moodboard Name
                            </label>
                            <input
                                type="text"
                                value={moodboardName}
                                onChange={(e) => setMoodboardName(e.target.value)}
                                style={{
                                    width: '100%',
                                    padding: 8,
                                    borderRadius: 4,
                                    border: '1px solid #444',
                                    background: '#222',
                                    color: '#fff',
                                    boxSizing: 'border-box',
                                }}
                            />
                        </div>

                        <button onClick={salvarMoodboard}>Save Moodboard</button>

                        <button onClick={novoMoodboard}>New Moodboard</button>

                        <button
                            onClick={() => {
                                cameraRef.current = {
                                    x: window.innerWidth / 2,
                                    y: window.innerHeight / 2,
                                    zoom: 1,
                                };
                                setZoomPct(100);
                                pedirRender();
                            }}
                        >
                            Reset Canvas
                        </button>

                        <button onClick={importarImagem}>Import Single Image</button>

                        <button
                            onClick={() => {
                                setEraserMode(false);
                                setDrawingMode(!drawingMode);
                            }}
                        >
                            {drawingMode ? 'Pen mode active' : 'Activate drawing'}
                        </button>

                        <button
                            onClick={() => {
                                setEraserMode(!eraserMode);
                                setDrawingMode(false);
                                selectedIdRef.current = null;
                                pedirRender();
                            }}
                        >
                            {eraserMode ? 'Eraser active' : 'Activate eraser'}
                        </button>
                    </div>

                    <div className="moodboard_menu_left">
                        {/* botão de abrir o grid */}
                        {showGrid ? (
                            <button onClick={() => setImportMultipleImages(true)}>Open Image GRID</button>
                        ) : null}

                        {/* botão de importar as imagens selecionadas */}
                        {importMultipleImages && (
                            <button
                                onClick={async () => {
                                    await handleImportSelectedImages();
                                    setShowGrid(true);
                                    setImportMultipleImages(false);
                                }}
                            >
                                Import Selected Images
                            </button>
                        )}

                        {/* grid em si */}
                        {importMultipleImages ? (
                            <div className="moodboard_menu_left_grid">
                                <main className="main">
                                    <SidebarLeft />

                                    <section className="content">
                                        <Toolbar />
                                        <MyVirtualGrid />
                                    </section>

                                    <AsideRight />
                                </main>
                            </div>
                        ) : null}
                    </div>
                </div>
            )}
        </div>
    );
};
