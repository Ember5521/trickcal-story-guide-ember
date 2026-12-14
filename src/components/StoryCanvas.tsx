"use client";

import React, { useState, useCallback, useEffect, useMemo, useRef, memo } from 'react';
import {
    Plus, Trash2, Settings, User, Youtube, Search,
    ChevronLeft, ChevronRight, Maximize2, Minimize2,
    X, RotateCcw, Home, StickyNote, Info, Monitor, Smartphone, Bell, Gamepad2,
    Image as ImageIcon, Shield, Library, Lightbulb, Save, MapPin, HelpCircle, FileSpreadsheet, Frame
} from 'lucide-react';
import * as api from '../lib/api';
import { imageUrl } from '../lib/api';
import { canUndo, createUndoStack, layoutSignature, record, undo as popUndo } from '../lib/undo.mjs';
import { resolveAnchor } from '../lib/curation.mjs';
import CurationNode from '@/components/CurationNode';
import BoardNode from '@/components/BoardNode';
import FanGamesModal from '@/components/FanGamesModal';
import YouTubeEmbed from './YouTubeEmbed';
import ReactFlow, {
    BaseEdge,
    Background,
    applyEdgeChanges,
    applyNodeChanges,
    Node,
    Edge,
    EdgeProps,
    Connection,
    addEdge,
    NodeChange,
    EdgeChange,
    MarkerType,
    getSmoothStepPath,
    ConnectionLineType,
    ConnectionMode,
    useReactFlow,
    ReactFlowProvider,
    useStore,
    Panel,
    PanOnScrollMode
} from 'reactflow';
import 'reactflow/dist/style.css';

import StoryNode, { StoryNodeData } from './StoryNode';
import { getSpecialStoryType, isSpecialStoryType } from './SpecialStoryType';

const nodeTypes = {
    storyNode: StoryNode,
    annotationNode: CurationNode,
    boardNode: BoardNode,
};

function RequiredChainEdge({ id, style, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition }: EdgeProps) {
    const [path, centerX, centerY] = getSmoothStepPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition });
    return <>
        <BaseEdge id={id} path={path} style={style} />
        <g transform={`translate(${centerX - 24} ${centerY - 24}) scale(2)`} pointerEvents="none" aria-label="필수 연결 체인">
            <circle cx="12" cy="12" r="11" fill="#0f172a" stroke="#38bdf8" strokeWidth="1.5" />
            <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" transform="translate(1.8 1.8) scale(0.85)" fill="none" stroke="#38bdf8" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
        </g>
    </>;
}

const edgeTypes = { requiredChain: RequiredChainEdge };

/**
 * 타입별 표준 틀 크기.
 *
 * 실제 D1 레이아웃 510개를 세어서 가장 많이 쓰인 크기로 잡았다. 리사이저가 자유
 * 비율이라 그동안 손으로 끌면서 12~80px씩 어긋난 값들이 쌓여 있었다.
 * 새로 만드는 노드와 "표준 크기로 맞추기" 버튼이 같은 표를 쓴다.
 *
 * etc는 이미지가 제각각이고 `object-contain`이라 표준을 두지 않는다.
 * annotation은 300x200 / 96x96 두 변종을 일부러 쓰므로 건드리지 않는다.
 * (레이아웃에 w/h가 아예 없는 옛 데이터의 폴백은 별개다 — 로드 쪽 getMigratedDimensions.)
 */
const STANDARD_SIZE: Record<string, { w: number; h: number }> = {
    main: { w: 406, h: 645 },
    theme: { w: 530, h: 271 },
    theme_x: { w: 530, h: 271 },
    theme_now: { w: 530, h: 271 },
    eternal: { w: 530, h: 271 },
    frontier: { w: 338, h: 541 },
    // 원 자체가 96px 이다. 박스를 더 크게 두면 핸들이 원 바깥 허공에 뜬다.
    annotation: { w: 96, h: 96 },
    board: { w: 360, h: 240 },
};

const defaultNodeSize = (type?: string) => {
    const std = STANDARD_SIZE[type ?? ''];
    return std ? { w: std.w, h: std.h } : { w: 300, h: 200 };
};

const initialNodes: Node<StoryNodeData>[] = [];
const initialEdges: Edge[] = [];
// Zoom Scale Constants (Internal 0.55 = Display 1.0 for slightly more zoomed-out view)
const SCALE_OUTER = 0.55; // Increased from 0.5 to make view slightly larger at 100%
const toDisplayZoom = (z: number) => z / SCALE_OUTER;
const fromDisplayZoom = (dz: number) => dz * SCALE_OUTER;

const viewportSelector = (state: any) => ({
    x: state.transform[0],
    y: state.transform[1],
    zoom: state.transform[2],
});

// Info 버튼 롱프레스 -> 관리자 진입. PC/모바일 같은 값을 쓴다.
const LONG_PRESS_MS = 1000;

function StoryCanvasInner({ onToggleView, isMobileView }: { onToggleView: () => void, isMobileView: boolean }) {
    const { setCenter, screenToFlowPosition, getViewport, setViewport } = useReactFlow();
    // Core State
    const [nodes, setNodes] = useState<Node<StoryNodeData>[]>(initialNodes);
    const [edges, setEdges] = useState<Edge[]>(initialEdges);
    const [isAdmin, setIsAdmin] = useState(false);
    const [isLoaded, setIsLoaded] = useState(false);

    // Load saved settings from localStorage
    const savedSettings = useMemo(() => {
        try {
            const raw = localStorage.getItem('user_settings');
            if (raw) return JSON.parse(raw);
        } catch { }
        return null;
    }, []);
    const [season, setSeason] = useState(savedSettings?.season ?? 1);
    const [viewType, setViewType] = useState<'recommended' | 'release' | 'elflix'>(savedSettings?.viewType ?? 'release');
    const [showInfo, setShowInfo] = useState(false);
    const [showTutorial, setShowTutorial] = useState(false);
    const [tutorialPositions, setTutorialPositions] = useState<{ key: string; label: string; x: number; y: number; side: 'bottom' | 'top'; anchorX: number; anchorY: number; estH: number }[]>([]);

    // Elevate tutorial-tagged buttons above overlay when tutorial is active
    useEffect(() => {
        if (showTutorial) {
            const els = document.querySelectorAll('[data-tutorial]');
            els.forEach(el => {
                const htmlEl = el as HTMLElement;
                htmlEl.style.position = 'relative';
                htmlEl.style.zIndex = '500';
                htmlEl.style.borderRadius = htmlEl.style.borderRadius || '12px';
            });
            return () => {
                els.forEach(el => {
                    const htmlEl = el as HTMLElement;
                    htmlEl.style.position = '';
                    htmlEl.style.zIndex = '';
                });
            };
        }
    }, [showTutorial]);

    // Unified function to collect and resolve tutorial element positions
    const updateTutorialPositions = useCallback(() => {
        const TOOLTIP_PAD = 8; // gap between button and tooltip
        const SCREEN_PAD = 8; // min distance from screen edge
        const vw = window.innerWidth;
        const vh = window.innerHeight;

        // Step 1: Collect raw positions from DOM (only visible elements)
        const raw: { key: string; label: string; anchorX: number; anchorY: number; btnBottom: number; btnTop: number; side: 'bottom' | 'top'; estW: number; estH: number }[] = [];
        document.querySelectorAll('[data-tutorial]').forEach(el => {
            const rect = el.getBoundingClientRect();
            // Critical fix: Skip hidden elements (important for mobile view layout differences)
            if (rect.width === 0 || rect.height === 0) return;

            const key = el.getAttribute('data-tutorial') || '';
            const label = el.getAttribute('data-tutorial-label') || '';
            const side: 'bottom' | 'top' = rect.top < vh / 2 ? 'bottom' : 'top';

            const lines = label.split('\n');
            const maxLineLength = Math.max(...lines.map(l => l.length));
            const estW = maxLineLength * 13 + 24;
            const estH = lines.length * 18 + 12;

            raw.push({
                key, label,
                anchorX: rect.left + rect.width / 2,
                anchorY: side === 'bottom' ? rect.bottom : rect.top,
                btnBottom: rect.bottom,
                btnTop: rect.top,
                side, estW, estH
            });
        });

        // Step 2: Clamp X to viewport bounds, set Y with padding from button
        const positioned = raw.map(r => {
            const halfW = r.estW / 2;
            let x = Math.max(SCREEN_PAD + halfW, Math.min(vw - SCREEN_PAD - halfW, r.anchorX));
            let y = r.side === 'bottom' ? r.btnBottom + TOOLTIP_PAD + 6 : r.btnTop - TOOLTIP_PAD - r.estH - 6;
            return { ...r, x, y };
        });

        // Step 3: Resolve overlaps (multi-pass to handle chain reactions)
        positioned.sort((a, b) => a.x - b.x);
        for (let pass = 0; pass < 3; pass++) {
            let changed = false;
            for (let i = 1; i < positioned.length; i++) {
                for (let j = 0; j < i; j++) {
                    const a = positioned[j];
                    const b = positioned[i];
                    if (a.side !== b.side) continue;

                    const aLeft = a.x - a.estW / 2 - 4;
                    const aRight = a.x + a.estW / 2 + 4;
                    const bLeft = b.x - b.estW / 2 - 4;
                    const bRight = b.x + b.estW / 2 + 4;
                    const hOverlap = aLeft < bRight && bLeft < aRight;
                    if (!hOverlap) continue;

                    const aTop = a.y;
                    const aBot = a.y + a.estH;
                    const bTop = b.y;
                    const bBot = b.y + b.estH;

                    if (aTop < bBot && bTop < aBot) {
                        const oldY = b.y;
                        if (b.side === 'bottom') {
                            b.y = aBot + 8;
                        } else {
                            b.y = aTop - b.estH - 8;
                        }
                        if (Math.abs(b.y - oldY) > 0.1) changed = true;
                    }
                }
            }
            if (!changed) break;
        }

        // Step 4: Clamp Y to viewport
        const finalItems = positioned.map(p => ({
            key: p.key,
            label: p.label,
            x: p.x,
            y: Math.max(SCREEN_PAD, Math.min(vh - SCREEN_PAD - p.estH, p.y)),
            side: p.side,
            anchorX: p.anchorX,
            anchorY: p.anchorY,
            estH: p.estH
        }));

        setTutorialPositions(finalItems);
    }, []);

    // Effect to update positions on window resize or when tutorial starts
    useEffect(() => {
        if (showTutorial) {
            updateTutorialPositions();
            window.addEventListener('resize', updateTutorialPositions);
            return () => window.removeEventListener('resize', updateTutorialPositions);
        }
    }, [showTutorial, updateTutorialPositions]);

    // UI State
    const [showForm, setShowForm] = useState(false);
    const [editingNodeId, setEditingNodeId] = useState<string | null>(null);
    const [searchQuery, setSearchQuery] = useState('');
    const [currentSearchIndex, setCurrentSearchIndex] = useState(0);
    const [isPlayingVideoId, setPlayingVideoId] = useState<string | null>(null);
    const [playingVideoStart, setPlayingVideoStart] = useState<number>(0);
    const [playingVideoEnd, setPlayingVideoEnd] = useState<number>(0);
    const [isModalFullscreen, setIsModalFullscreen] = useState(false);
    const [edgeType, setEdgeType] = useState<'step' | 'straight'>('step');
    const [isUploading, setIsUploading] = useState(false);

    // Memo State
    const [showMemo, setShowMemo] = useState(false);
    const [memoText, setMemoText] = useState('');

    // Filter State
    const [importanceFilter, setImportanceFilter] = useState<0 | 1 | 2>(savedSettings?.importanceFilter ?? 0);

    // Image Browser State
    const [showGallery, setShowGallery] = useState(false);
    const [storageImages, setStorageImages] = useState<any[]>([]);
    const [isLoadingGallery, setIsLoadingGallery] = useState(false);
    const [galleryFolder, setGalleryFolder] = useState<string>('all');
    const [showMasterLibrary, setShowMasterLibrary] = useState(false);
    const [masterStories, setMasterStories] = useState<any[]>([]);
    const [isFetchingMasters, setIsFetchingMasters] = useState(false);
    const [libraryCategory, setLibraryCategory] = useState<'main' | 'theme' | 'etc' | 'special' | 'annotation' | 'board'>('main');
    const [masterSearchQuery, setMasterSearchQuery] = useState('');
    const [showUpdateLog, setShowUpdateLog] = useState(false);
    const [showFanGames, setShowFanGames] = useState(false);
    const [updateLogContent, setUpdateLogContent] = useState('');
    const [lastUpdateAt, setLastUpdateAt] = useState<string | null>(null);
    const [hasNewUpdate, setHasNewUpdate] = useState(false);
    const [isSavingUpdate, setIsSavingUpdate] = useState(false);
    const [navHighlightedNodeId, setNavHighlightedNodeId] = useState<string | null>(null);
    const [isNavigating, setIsNavigating] = useState(false);
    const isNavigatingRef = useRef(false);

    const containerRef = useRef<HTMLDivElement>(null);
    const fileInputRef = useRef<HTMLInputElement>(null);
    const edgeClickTimeoutRef = useRef<NodeJS.Timeout | null>(null);
    const isInitialFocusDone = useRef(false);
    const edgesRef = useRef(edges);
    const pendingScrollStoryId = useRef<string | null>(null);
    useEffect(() => { edgesRef.current = edges; }, [edges]);

    // YouTube ID & Timestamp Extractor
    const getYouTubeInfo = (url: string) => {
        if (!url) return null;
        const idRegExp = /^(?:https?:\/\/)?(?:www\.)?(?:youtube\.com\/(?:[^\/\n\s]+\/\S+\/|(?:v|e(?:mbed)?)\/|\S*?[?&]v=)|youtu\.be\/)([a-zA-Z0-9_-]{11})/;
        const idMatch = url.match(idRegExp);
        if (!idMatch) return null;

        const id = idMatch[1];
        let startTime = 0;
        let endTime = 0;

        // Extract start time
        const startMatch = url.match(/[?&](t|start)=([^&#]+)/);
        if (startMatch) {
            const timeStr = startMatch[2];
            if (/^\d+$/.test(timeStr)) {
                startTime = parseInt(timeStr, 10);
            } else {
                // Handle 1m30s etc
                const h = timeStr.match(/(\d+)h/);
                const m = timeStr.match(/(\d+)m/);
                const s = timeStr.match(/(\d+)s/);
                if (h) startTime += parseInt(h[1], 10) * 3600;
                if (m) startTime += parseInt(m[1], 10) * 60;
                if (s) startTime += parseInt(s[1], 10);
            }
        }

        // Extract end time
        const endMatch = url.match(/[?&]end=([^&#]+)/);
        if (endMatch) {
            const timeStr = endMatch[1];
            if (/^\d+$/.test(timeStr)) {
                endTime = parseInt(timeStr, 10);
            }
        }

        return { id, startTime, endTime };
    };

    useEffect(() => {
        const fetchUpdateLog = async () => {
            try {
                const [data] = await api.fetchUpdates();
                if (!data) return;

                setUpdateLogContent(data.content);
                setLastUpdateAt(data.updated_at);

                // Check if there's a new update since last visit
                const lastRead = localStorage.getItem('last_read_update_at');
                if (!lastRead || new Date(data.updated_at) > new Date(lastRead)) {
                    setHasNewUpdate(true);
                }
            } catch (err) {
                console.error("Failed to fetch update log:", err);
            }
        };

        fetchUpdateLog();

        // Auto-open info panel on first visit
        const introCompleted = localStorage.getItem('intro_completed');
        if (!introCompleted) {
            setShowInfo(true);
        }
    }, []);

    // Persist settings changes to localStorage
    useEffect(() => {
        const settings = { viewType, season, importanceFilter };
        localStorage.setItem('user_settings', JSON.stringify(settings));
    }, [viewType, season, importanceFilter]);

    // 갤러리가 열릴 때 스토리지 이미지를 페칭하는 트리거
    useEffect(() => {
        if (showGallery) {
            fetchStorageImages();
        }
    }, [showGallery]);

    // Unified Play Video Handler
    const handlePlayVideo = useCallback((url: string) => {
        const info = getYouTubeInfo(url);
        if (info) {
            setPlayingVideoId(info.id);
            setPlayingVideoStart(info.startTime);
            setPlayingVideoEnd(info.endTime);
        }
    }, []);

    const matchedNodeIds = useMemo(() => {
        const query = searchQuery.toLowerCase();
        if (query.length < 2) return [];
        return nodes.filter(node => node.type === 'storyNode' &&
            (node.data.importance || 0) >= importanceFilter &&
            (node.data.label?.toLowerCase().includes(query) || node.data.protagonist?.toLowerCase().includes(query))
        ).map(node => node.id);
    }, [nodes, searchQuery, importanceFilter]);
    const matchedNodeIdSet = useMemo(() => new Set(matchedNodeIds), [matchedNodeIds]);

    // Filtered Nodes
    const displayNodes = useMemo(() => {
        const byId = new Map(nodes.map(n => [n.id, n]));
        const isStory = (id: string) => byId.get(id)?.type === 'storyNode';

        return nodes.map(node => {
            // PC Version: Hide nodes if importance is below filter level
            // Curation nodes (annotation) are always shown or treated as importance 2
            const isBelowImportance = node.type !== 'annotationNode' && node.type !== 'boardNode' && (node.data.importance || 0) < importanceFilter;
            let isHidden = isBelowImportance;

            // 큐레이션은 앵커 카드의 코너에 물린다. 원(96px) 중심을 카드 모서리에
            // 맞추면 원의 1/4 이 카드 안으로 들어간다. 좌표는 앵커에서 파생되므로
            // 저장된 x/y 는 무시하고 드래그도 막는다.
            let position = node.position;
            let draggable: boolean | undefined = undefined;
            let side: 'before' | 'after' | undefined = undefined;

            if (node.type === 'annotationNode') {
                const hit = resolveAnchor(node.id, edges, isStory);
                const anchor = hit ? byId.get(hit.anchorId) : undefined;
                if (hit && anchor) {
                    side = hit.side as 'before' | 'after';
                    const aw = anchor.width || 300;
                    position = {
                        x: side === 'before' ? anchor.position.x - 48 : anchor.position.x + aw - 48,
                        y: anchor.position.y - 48,
                    };
                    draggable = false;
                    // 앵커가 필터로 사라지면 주석도 같이 사라져야 한다.
                    isHidden = (anchor.data.importance || 0) < importanceFilter;
                }
            }

            return {
                ...node,
                position,
                ...(draggable === false ? { draggable: false } : {}),
                zIndex: node.type === 'annotationNode' && side ? 20 : undefined,
                hidden: isHidden,
                data: {
                    ...node.data,
                    isAdmin,
                    anchorSide: side,
                    unanchored: node.type === 'annotationNode' && !side,
                    highlighted: matchedNodeIdSet.has(node.id),
                    isRecentlyNavigated: navHighlightedNodeId === node.id,
                    onPlayVideo: handlePlayVideo
                }
            };
        });
    }, [nodes, edges, matchedNodeIdSet, isAdmin, handlePlayVideo, navHighlightedNodeId, importanceFilter]);

    // Master Library Search Filtering
    const filteredMasterStories = useMemo(() => {
        const query = masterSearchQuery.toLowerCase().trim();
        const categoryFiltered = masterStories.filter(m => {
            if (libraryCategory === 'theme') {
                return m.type === 'theme' || m.type === 'theme_x' || m.type === 'theme_now';
            }
            if (libraryCategory === 'special') return isSpecialStoryType(m.type);
            return m.type === libraryCategory;
        });
        if (!query) return categoryFiltered;
        return categoryFiltered.filter(m =>
            m.label?.toLowerCase().includes(query) ||
            m.protagonist?.toLowerCase().includes(query)
        );
    }, [masterStories, libraryCategory, masterSearchQuery]);

    // Dynamic Edge Logic (Skip hidden nodes)
    // Dynamic Edge Logic (Skip hidden nodes)
    const displayEdges = useMemo(() => {
        const visibleNodesArray = displayNodes.filter(n => !n.hidden);
        const visibleNodeIds = new Set(visibleNodesArray.map(n => n.id));
        const curationIds = new Set(displayNodes.filter(n => n.type === 'annotationNode').map(n => n.id));
        const isCurationEdge = (e: { source: string; target: string }) =>
            curationIds.has(e.source) || curationIds.has(e.target);

        const filterColors = {
            0: '#cbd5e1', // Match default edge color from onConnect
            1: '#bef264', // 권장 (Lime-300)
            2: '#fb7185'  // 압축 (Rose-400)
        };
        const activeColor = filterColors[importanceFilter as keyof typeof filterColors];

        // Standard specifications from onConnect
        const stdWidth = 6;
        const stdMarkerSize = 10;

        // 1. Collect all Potential Edges first (without handles)
        const rawEdges: any[] = [];

        // Saved connections
        edges.forEach(e => {
            if (e.data?.mobileChain === true) return;
            if (!visibleNodeIds.has(e.source) || !visibleNodeIds.has(e.target)) return;
            // 큐레이션은 카드 코너에 물려 있어 선을 그릴 필요가 없다. 다만 관리자는
            // 연결을 지우려면 클릭할 대상이 있어야 하므로 관리자에게만 남긴다.
            if (isCurationEdge(e) && !isAdmin) return;
            rawEdges.push({ ...e, isVirtual: false });
        });

        // Build reachability map for solid connections
        // 큐레이션 엣지는 이야기 흐름이 아니라 주석이 붙는 자리다. 도달성 계산에
        // 넣으면 A -> 큐레이션 -> B 로 이어진 것처럼 취급돼 없는 순서가 생긴다.
        const solidTargetMap = new Map<string, string[]>();
        rawEdges.forEach(e => {
            if (isCurationEdge(e)) return;
            if (!solidTargetMap.has(e.source)) solidTargetMap.set(e.source, []);
            solidTargetMap.get(e.source)!.push(e.target);
        });

        const isReachableSolid = (startId: string, endId: string) => {
            const queue = [startId];
            const visited = new Set<string>();
            while (queue.length > 0) {
                const curr = queue.shift()!;
                if (curr === endId) return true;
                if (visited.has(curr)) continue;
                visited.add(curr);
                solidTargetMap.get(curr)?.forEach(t => queue.push(t));
            }
            return false;
        };

        if (importanceFilter !== 0) {
            // Traversal Map for Full Database Edges
            const fullEdgeMap = new Map<string, string[]>();
            edges.forEach(e => {
                if (e.data?.mobileChain === true) return;
                // 여기서 큐레이션 엣지를 빼지 않으면, 방문자 화면에서는 실선을 그리지
                // 않으므로 "연결이 없다"고 보고 대신 가상 점선을 그려버린다.
                if (isCurationEdge(e)) return;
                if (!fullEdgeMap.has(e.source)) fullEdgeMap.set(e.source, []);
                fullEdgeMap.get(e.source)!.push(e.target);
            });

            const isReachableFull = (startId: string, endId: string) => {
                const queue = [startId];
                const visited = new Set<string>();
                while (queue.length > 0) {
                    const curr = queue.shift()!;
                    if (curr === endId) return true;
                    if (visited.has(curr)) continue;
                    visited.add(curr);
                    fullEdgeMap.get(curr)?.forEach(t => queue.push(t));
                }
                return false;
            };

            const findNextVisible = (startId: string): Set<string> => {
                const found = new Set<string>();
                const queue: string[] = [startId];
                const visited = new Set<string>();
                while (queue.length > 0) {
                    const current = queue.shift()!;
                    if (visited.has(current)) continue;
                    visited.add(current);
                    const targets = fullEdgeMap.get(current) || [];
                    for (const targetId of targets) {
                        if (visibleNodeIds.has(targetId)) found.add(targetId);
                        else if (!visited.has(targetId)) queue.push(targetId);
                    }
                }
                return found;
            };

            visibleNodesArray.forEach(sourceNode => {
                // 큐레이션은 흐름의 시작점이 될 수 없다.
                if (curationIds.has(sourceNode.id)) return;
                const allTargets = Array.from(findNextVisible(sourceNode.id));
                // Refinement: Filter out targets that are reachable from other targets in the same set
                const immediateTargets = allTargets.filter(t => {
                    return !allTargets.some(other => (other !== t && isReachableFull(other, t)));
                });

                immediateTargets.forEach(targetId => {
                    if (isReachableSolid(sourceNode.id, targetId)) return;
                    rawEdges.push({
                        id: `v_${sourceNode.id}_${targetId}`,
                        source: sourceNode.id,
                        target: targetId,
                        isVirtual: true
                    });
                });
            });
        }

        // 2. Global Greedy Handle Assignment
        // Rule: One arrow per anchor, prioritize shortest distance
        const occupied = new Map<string, Set<string>>();
        const getOccupied = (id: string) => {
            if (!occupied.has(id)) occupied.set(id, new Set());
            return occupied.get(id)!;
        };

        const assignmentsList: any[] = [];
        rawEdges.forEach((edge, index) => {
            const sNode = displayNodes.find(n => n.id === edge.source);
            const tNode = displayNodes.find(n => n.id === edge.target);
            if (!sNode || !tNode) return;

            const s = { x: sNode.position.x, y: sNode.position.y, w: sNode.width || 256, h: sNode.height || 180 };
            const t = { x: tNode.position.x, y: tNode.position.y, w: tNode.width || 256, h: tNode.height || 180 };

            const sAnchors = {
                top: { x: s.x + s.w / 2, y: s.y },
                bottom: { x: s.x + s.w / 2, y: s.y + s.h },
                left: { x: s.x, y: s.y + s.h / 2 },
                right: { x: s.x + s.w, y: s.y + s.h / 2 }
            };
            const tAnchors = {
                top: { x: t.x + t.w / 2, y: t.y },
                bottom: { x: t.x + t.w / 2, y: t.y + t.h },
                left: { x: t.x, y: t.y + t.h / 2 },
                right: { x: t.x + t.w, y: t.y + t.h / 2 }
            };

            Object.entries(sAnchors).forEach(([sId, sPos]) => {
                Object.entries(tAnchors).forEach(([tId, tPos]) => {
                    const d = Math.sqrt(Math.pow(sPos.x - tPos.x, 2) + Math.pow(sPos.y - tPos.y, 2));
                    assignmentsList.push({ edgeIdx: index, sId, tId, d });
                });
            });
        });

        // Sort by distance shortest first
        assignmentsList.sort((a, b) => a.d - b.d);

        const assignedEdges = new Map<number, { bS: string, bT: string }>();
        const edgeAssigned = new Set<number>();

        // First pass: Assign to free anchors ONLY
        assignmentsList.forEach(item => {
            if (edgeAssigned.has(item.edgeIdx)) return;
            const edge = rawEdges[item.edgeIdx];
            // 큐레이션 엣지는 관리자가 고른 코너 핸들을 그대로 쓴다. 여기서 앵커를
            // 점유하면 스토리 엣지가 쓸 자리만 뺏는다.
            if (isCurationEdge(edge)) return;
            if (!getOccupied(edge.source).has(item.sId) && !getOccupied(edge.target).has(item.tId)) {
                assignedEdges.set(item.edgeIdx, { bS: item.sId, bT: item.tId });
                getOccupied(edge.source).add(item.sId);
                getOccupied(edge.target).add(item.tId);
                edgeAssigned.add(item.edgeIdx);
            }
        });

        // Second pass: Fallback for remaining edges (ignore occupancy if anchors are full)
        rawEdges.forEach((edge, index) => {
            if (edgeAssigned.has(index)) return;
            let minD = Infinity, bestS = 'bottom', bestT = 'top';
            assignmentsList.filter(a => a.edgeIdx === index).forEach(a => {
                if (a.d < minD) { minD = a.d; bestS = a.sId; bestT = a.tId; }
            });
            assignedEdges.set(index, { bS: bestS, bT: bestT });
            edgeAssigned.add(index);
        });

        // 3. Construct Final Edge Objects
        // 큐레이션이 걸린 엣지는 이야기 흐름이 아니라 주석이 붙는 자리를 뜻한다.
        // 같은 굵기/색으로 그리면 순서선과 섞여 읽히므로 가늘고 옅은 점선으로 구분한다.
        // 색은 붙은 코너를 따라간다 — 좌측(보기 전) 호박, 우측(본 후) 하늘.
        return rawEdges.map((re, idx) => {
            const { bS, bT } = assignedEdges.get(idx)!;
            const isCuration = isCurationEdge(re);
            const required = !isCuration && !re.isVirtual && re.data?.required === true;
            const anchorHandle = curationIds.has(re.source) ? re.targetHandle : re.sourceHandle;
            const color = isCuration ? (anchorHandle === 'topRight' ? '#0ea5e9' : '#f59e0b') : required ? '#38bdf8' : activeColor;

            const style: any = { strokeWidth: isCuration ? 2 : required ? 6 : stdWidth, stroke: color, opacity: isCuration ? 0.5 : 1 };
            if (required) style.filter = 'drop-shadow(0 0 2px rgba(56, 189, 248, 0.4))';
            if (isCuration) style.strokeDasharray = '6,6';
            else if (!required) style.strokeDasharray = '12,8';

            return {
                ...re,
                // 큐레이션은 관리자가 고른 코너를 유지한다. 최단거리 재배정에 맡기면
                // 앞/뒤 의미가 화면에서 멋대로 바뀐다.
                sourceHandle: isCuration ? re.sourceHandle : bS,
                targetHandle: isCuration ? re.targetHandle : bT,
                type: required ? 'requiredChain' : 'smoothstep',
                animated: !isCuration && !required,
                markerStart: undefined,
                markerEnd: required ? undefined : {
                    type: MarkerType.ArrowClosed,
                    color,
                    width: isCuration ? 6 : stdMarkerSize,
                    height: isCuration ? 6 : stdMarkerSize
                },
                style
            };
        });
    }, [edges, displayNodes, importanceFilter, isAdmin]);

    // Canvas Bounds (Requirement: Restrict movement based on nodes)
    const translateExtent = useMemo(() => {
        // Allow infinite movement in Admin mode for free node placement
        if (isAdmin || nodes.length === 0) return undefined;

        const minX = Math.min(...nodes.map(n => n.position.x));
        const maxX = Math.max(...nodes.map(n => n.position.x + (n.width || 256)));
        const minY = Math.min(...nodes.map(n => n.position.y));
        const maxY = Math.max(...nodes.map(n => n.position.y + (n.height || 350)));

        const padX = 1500; // Extra space for horizontal scrolling
        const padY = 1000; // Extra space for vertical scrolling

        return [
            [minX - padX, minY - padY],
            [maxX + padX, maxY + padY]
        ] as [[number, number], [number, number]];
    }, [nodes, isAdmin]);

    // Navigation & Camera
    const focusNodeXOnly = useCallback((nodeId: string) => {
        const node = nodes.find(n => n.id === nodeId);
        if (node) {
            const { y, zoom: currentZoom } = getViewport();
            const nodeW = node.width || 256;
            const nextZoom = fromDisplayZoom(1.0);

            // Calculate world Y center to preserve visual vertical position during zoom change
            const worldYCenter = (window.innerHeight / 2 - y) / currentZoom;

            // Goal: Center the node horizontally and set zoom to 100%
            const nextX = (window.innerWidth / 2) - (node.position.x + nodeW / 2) * nextZoom;
            const nextY = (window.innerHeight / 2) - worldYCenter * nextZoom;

            // Block mouse input during auto-navigation
            isNavigatingRef.current = true;
            setIsNavigating(true);
            setViewport({ x: nextX, y: nextY, zoom: nextZoom }, { duration: 700 });
            setTimeout(() => {
                isNavigatingRef.current = false;
                setIsNavigating(false);
            }, 800);

            // Trigger 1-second highlight
            setNavHighlightedNodeId(nodeId);
            setTimeout(() => setNavHighlightedNodeId(null), 2000);
        }
    }, [nodes, getViewport, setViewport]);

    useEffect(() => {
        if (matchedNodeIds.length > 0) {
            setCurrentSearchIndex(0);
            focusNodeXOnly(matchedNodeIds[0]);
        }
    }, [matchedNodeIds, focusNodeXOnly]);

    const navigateSearch = (dir: 'next' | 'prev') => {
        if (matchedNodeIds.length === 0) return;
        let idx = dir === 'next' ? currentSearchIndex + 1 : currentSearchIndex - 1;
        if (idx >= matchedNodeIds.length) idx = 0;
        if (idx < 0) idx = matchedNodeIds.length - 1;
        setCurrentSearchIndex(idx);
        focusNodeXOnly(matchedNodeIds[idx]);
    };

    const goToLastWatched = useCallback(() => {
        const last = localStorage.getItem('last_watched_story');
        if (!last) return;

        const { id: storyId, season: savedSeason } = JSON.parse(last);
        if (!storyId) return;

        // Find target first if in same season
        const targetNode = nodes.find(n => n.data.story_id === storyId);

        // Clear search when navigating to last watched
        setSearchQuery('');

        if (savedSeason && savedSeason !== season) {
            pendingScrollStoryId.current = storyId;
            setIsLoaded(false); // Ensure clean state for seasonal jump
            setSeason(savedSeason);
        } else if (targetNode) {
            // Small delay to ensure search clear doesn't block highlight state
            setTimeout(() => focusNodeXOnly(targetNode.id), 100);
        }
    }, [season, nodes, focusNodeXOnly, setSearchQuery, setIsLoaded]);

    // Handle cross-season pending navigation
    useEffect(() => {
        if (isLoaded && pendingScrollStoryId.current) {
            const storyId = pendingScrollStoryId.current;
            const targetNode = nodes.find(n => n.data.story_id === storyId);
            if (targetNode) {
                pendingScrollStoryId.current = null;
                // Small delay to ensure ReactFlow is ready for viewport changes
                setTimeout(() => focusNodeXOnly(targetNode.id), 200);
            }
        }
    }, [nodes, isLoaded, focusNodeXOnly]);

    // Sub-component for Central Divider to isolate re-renders
    const CentralDivider = memo(() => {
        const [tX, tY, tZoom] = useStore(state => state.transform);
        return (
            <div
                className="absolute left-0 w-full pointer-events-none z-0"
                style={{
                    top: tY + 250 * tZoom,
                    height: Math.max(1, 1.5 * tZoom),
                    background: 'linear-gradient(90deg, transparent 0%, rgba(255,255,255,0.05) 10%, rgba(255,255,255,0.3) 50%, rgba(255,255,255,0.05) 90%, transparent 100%)',
                    boxShadow: `0 0 ${20 * tZoom}px rgba(99, 102, 241, 0.2)`
                }}
            >
                <div
                    className="absolute left-10 -top-10 flex flex-col gap-1 opacity-20 transition-opacity active:opacity-40"
                    style={{ transform: `scale(${tZoom})`, transformOrigin: 'left bottom' }}
                >
                    <span className="text-[25px] font-black tracking-[0.4em] text-white uppercase whitespace-nowrap">메인 스토리 & 테마극장 관련</span>
                    <div className="h-px w-48 bg-gradient-to-r from-white/60 to-transparent" />
                </div>
                <div
                    className="absolute left-10 top-2 flex flex-col gap-1 opacity-20 transition-opacity active:opacity-40"
                    style={{ transform: `scale(${tZoom})`, transformOrigin: 'left top' }}
                >
                    <div className="h-px w-48 bg-gradient-to-r from-white/60 to-transparent" />
                    <span className="text-[25px] font-black tracking-[0.4em] text-white uppercase whitespace-nowrap">사복 스토리 & 기타</span>
                </div>
            </div>
        );
    });

    // Sub-component for Zoom Control to isolate re-renders
    const ZoomControl = memo(({ onReset }: { onReset: () => void }) => {
        const tZoom = useStore(state => state.transform[2]);
        const { getViewport, setViewport } = useReactFlow();
        const currentDisplayZoom = toDisplayZoom(tZoom);

        const onChange = (e: React.ChangeEvent<HTMLInputElement>) => {
            const nextDisplayZoom = parseFloat(e.target.value);
            const { x, y, zoom: currentZoom } = getViewport();
            const nextZoom = fromDisplayZoom(nextDisplayZoom);
            const worldXCenter = (window.innerWidth / 2 - x) / currentZoom;
            const worldYCenter = (window.innerHeight / 2 - y) / currentZoom;
            const nextX = (window.innerWidth / 2) - worldXCenter * nextZoom;
            const nextY = (window.innerHeight / 2) - worldYCenter * nextZoom;
            setViewport({ x: nextX, y: nextY, zoom: nextZoom }, { duration: 0 });
        };

        return (
            <div className="flex items-center gap-4 bg-slate-800/90 p-3 pr-5 rounded-3xl backdrop-blur-md border border-slate-700 shadow-2xl">
                <button onClick={onReset} className="bg-slate-700/50 hover:bg-slate-600 text-white p-2 rounded-2xl transition-all flex items-center gap-2 group">
                    <RotateCcw size={18} />
                    <span className="text-xs font-bold">확대/축소 초기화</span>
                </button>
                <div className="h-6 w-px bg-slate-700 mx-1" />
                <div className="flex items-center gap-4">
                    <span className="text-xs font-mono font-bold text-indigo-400">{Math.round(currentDisplayZoom * 100)}%</span>
                    <input type="range" min="0.6" max="1.5" step="0.01" value={currentDisplayZoom} onChange={onChange} className="w-40 h-1.5 bg-slate-700 rounded-lg appearance-none cursor-pointer accent-indigo-500" />
                </div>
            </div>
        );
    });

    const initialFocus = useCallback(() => {
        // Find the leftmost node (Requirement: Start from the very left)
        const sortedNodes = [...nodes].sort((a, b) => a.position.x - b.position.x);
        const targetNode = sortedNodes[0];

        if (targetNode) {
            const nodeW = targetNode.width || 256;
            const nextZoom = fromDisplayZoom(1.0);

            // X position: Left node at 1/3 of screen
            const nextX = (window.innerWidth / 3) - (targetNode.position.x + nodeW / 2) * nextZoom;

            // Y position: Unified with resetView logic (centralized with offset)
            const minY = Math.min(...nodes.map(n => n.position.y));
            const maxY = Math.max(...nodes.map(n => n.position.y + (n.height || 350)));
            const worldYCenter = (minY + maxY) / 2;
            const nextY = (window.innerHeight / 2) - ((worldYCenter + 60) * nextZoom); // Offset to slightly raise nodes

            // Block mouse input during auto-navigation
            isNavigatingRef.current = true;
            setIsNavigating(true);
            setViewport({ x: nextX, y: nextY, zoom: nextZoom }, { duration: 1000 });
            setTimeout(() => {
                isNavigatingRef.current = false;
                setIsNavigating(false);
            }, 1100);
        }
    }, [nodes, setViewport]);

    const resetView = useCallback(() => {
        if (nodes.length > 0) {
            const { x, zoom } = getViewport();

            // Calculate world Y center of all visible nodes
            const minY = Math.min(...nodes.map(n => n.position.y));
            const maxY = Math.max(...nodes.map(n => n.position.y + (n.height || 350)));
            const worldYCenter = (minY + maxY) / 2;

            // Core Logic: Preserve current X world center point on screen
            const worldXCenter = (window.innerWidth / 2 - x) / zoom;

            const nextZoom = fromDisplayZoom(1.0);
            const nextX = (window.innerWidth / 2) - (worldXCenter * nextZoom);
            // Synchronized with initialFocus (Increased to 300) to keep Y position consistent across reset/initial focus
            const nextY = (window.innerHeight / 2) - ((worldYCenter + 60) * nextZoom);

            // Block mouse input during auto-navigation
            isNavigatingRef.current = true;
            setIsNavigating(true);
            setViewport({ x: nextX, y: nextY, zoom: nextZoom }, { duration: 800 });
            setTimeout(() => {
                isNavigatingRef.current = false;
                setIsNavigating(false);
            }, 900);
        }
    }, [nodes, getViewport, setViewport]);

    // Zoom Control logic moved to ZoomControl sub-component

    // Persistence
    const saveLocal = useCallback((n: Node<StoryNodeData>[], e: Edge[]) => {
        try {
            localStorage.setItem(`stories_s${season}`, JSON.stringify(n));
            localStorage.setItem(`edges_s${season}`, JSON.stringify(e));
        } catch (err) {
            // If quota exceeded, just log it. Cloud will handle the source of truth.
            console.warn("Local storage quota exceeded. Relying on cloud sync.", err);
        }
    }, [season]);

    // 되돌리기 (관리자 전용). 한 단계 = 동작 하나 (이동 하나, 리사이즈 하나, 삭제 하나).
    // 규칙은 src/lib/undo.mjs에 있다.
    const undoStack = useRef(createUndoStack<{ nodes: Node<StoryNodeData>[]; edges: Edge[] }>());
    const [undoAvailable, setUndoAvailable] = useState(false);
    // 드래그/리사이즈는 손 뗄 때까지 상태가 수십 번 갱신된다. 그 구간을 한 단계로 묶으려고
    // ReactFlow가 주는 dragging/resizing 플래그를 onNodesChange에서 여기 받아둔다.
    const gestureRef = useRef(false);
    // 관리자 진입 시점의 배치. "변경 취소하고 나가기"가 여기로 되돌린다.
    const adminBaseRef = useRef<{ nodes: Node<StoryNodeData>[]; edges: Edge[] } | null>(null);

    useEffect(() => {
        // 로드 직후의 빈 상태를 기준선으로 잡으면 되돌리기가 캔버스를 비워버린다.
        if (!isAdmin || !isLoaded || nodes.length === 0) return;
        if (!adminBaseRef.current) adminBaseRef.current = { nodes, edges };
        record(undoStack.current, { nodes, edges }, (s) => layoutSignature(s.nodes, s.edges), gestureRef.current);
        setUndoAvailable(canUndo(undoStack.current));
    }, [nodes, edges, isAdmin, isLoaded]);

    // 시즌/뷰가 바뀌면 다른 레이아웃이다. 이전 스택을 들고 가면 남의 배치를 덮어쓴다.
    useEffect(() => {
        undoStack.current = createUndoStack();
        adminBaseRef.current = null;
        setUndoAvailable(false);
    }, [season, viewType]);

    const handleUndo = useCallback(() => {
        const prev = popUndo(undoStack.current);
        setUndoAvailable(canUndo(undoStack.current));
        if (!prev) return;
        setNodes(prev.nodes);
        setEdges(prev.edges);
        // 클라우드 저장은 아래 2초 디바운스 이펙트가 알아서 따라온다.
    }, [setNodes, setEdges]);

    useEffect(() => {
        if (!isAdmin) return;
        const onKey = (ev: KeyboardEvent) => {
            if (!(ev.ctrlKey || ev.metaKey) || ev.key.toLowerCase() !== 'z') return;
            const tag = (ev.target as HTMLElement | null)?.tagName;
            if (tag === 'INPUT' || tag === 'TEXTAREA') return;   // 폼 입력은 브라우저 기본 실행취소에 맡긴다
            ev.preventDefault();
            handleUndo();
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [isAdmin, handleUndo]);

    const syncToCloud = async (n: Node<StoryNodeData>[], e: Edge[]) => {
        if (!isAdmin) return false;

        try {
            // Convert React Flow nodes to layout storage format (only id, story_id, position, and mobile coords)
            const layoutNodes = n.map(node => {
                const base = {
                    id: node.id,
                    type: node.type,
                    x: node.position.x,
                    y: node.position.y,
                    w: node.width || (node.type === 'annotationNode' ? 96 : 300),
                    h: node.height || (node.type === 'annotationNode' ? 96 : 200),
                };

                if (node.type === 'annotationNode' || node.type === 'boardNode') {
                    return {
                        ...base,
                        // 큐레이션도 master_stories 행을 가진다. 여기서 story_id를 빠뜨리면
                        // 라이브러리에서 불러온 노드가 저장 즉시 master와 끊긴다.
                        story_id: (node.data as any).story_id,
                        content: node.data.content
                    };
                }

                return {
                    ...base,
                    story_id: (node.data as any).story_id,
                    m_x: node.data.m_x,
                    m_y: node.data.m_y,
                    splitType: node.data.splitType
                };
            });

            await api.saveLayout(viewType, season, layoutNodes, e);
            return true;
        } catch (err) {
            console.error("레이아웃 저장 실패:", err);
            alert(err instanceof Error ? err.message : "저장에 실패했습니다.");
            return false;
        }
    };

    // Wheel Handler
    useEffect(() => {
        const el = containerRef.current;
        if (!el) return;

        const handleWheel = (e: WheelEvent) => {
            if (isNavigatingRef.current) {
                e.preventDefault();
                e.stopPropagation();
                return;
            }
            if (Math.abs(e.deltaY) > 0 || Math.abs(e.deltaX) > 0) {
                e.preventDefault();
                e.stopPropagation();
                const { x, y, zoom } = getViewport();
                const moveAmount = (e.deltaY !== 0 ? e.deltaY : e.deltaX) * 1.5;

                let nextX = x - moveAmount;
                let nextY = y;

                // Clamp movement based on translateExtent to prevent infinite scrolling
                // Only for users to keep focus, admins can move freely
                if (!isAdmin && translateExtent) {
                    const [[minX, minY], [maxX, maxY]] = translateExtent;
                    const xLimitMin = window.innerWidth - maxX * zoom;
                    const xLimitMax = -minX * zoom;
                    const yLimitMin = window.innerHeight - maxY * zoom;
                    const yLimitMax = -minY * zoom;

                    nextX = Math.max(xLimitMin, Math.min(xLimitMax, nextX));
                    nextY = Math.max(yLimitMin, Math.min(yLimitMax, nextY));
                }

                setViewport({ x: nextX, y: nextY, zoom }, { duration: 0 });
            }
        };

        const flowEl = el.querySelector('.react-flow__renderer');
        const target = flowEl || el;
        target.addEventListener('wheel', handleWheel as any, { passive: false, capture: true });
        return () => target.removeEventListener('wheel', handleWheel as any, { capture: true });
    }, [getViewport, setViewport, isAdmin, nodes]);

    // Arrow Key Fine Movement (1px)
    useEffect(() => {
        if (!isAdmin) return;

        const handleKeyDown = (e: KeyboardEvent) => {
            const isArrowKey = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key);
            if (!isArrowKey) return;

            // Ignore if typing in an input/textarea
            const target = e.target as HTMLElement;
            if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable) return;

            e.preventDefault();
            const step = e.shiftKey ? 10 : 1;

            setNodes(nds => {
                const anySelected = nds.some(n => n.selected);
                if (!anySelected) return nds;

                const nextNodes = nds.map(node => {
                    if (node.selected) {
                        let { x, y } = node.position;
                        if (e.key === 'ArrowUp') y -= step;
                        if (e.key === 'ArrowDown') y += step;
                        if (e.key === 'ArrowLeft') x -= step;
                        if (e.key === 'ArrowRight') x += step;
                        return { ...node, position: { x, y } };
                    }
                    return node;
                });

                saveLocal(nextNodes, edgesRef.current);
                return nextNodes;
            });
        };

        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [isAdmin, setNodes, saveLocal]);



    useEffect(() => {
        const load = async () => {
            setNodes([]);
            setEdges([]);
            setIsLoaded(false);

            try {
                // Worker가 레이아웃과 그것이 참조하는 스토리를 한 번에 조인해 돌려준다.
                // (예전에는 레이아웃을 받고 story_id를 모아 두 번째 요청을 따로 보냈다.)
                const layout = await api.fetchLayout(viewType, season);
                const layoutNodes = layout.nodes as any[];

                if (layoutNodes.length === 0) {
                    console.warn("Layout not found for", viewType, season);
                    setIsLoaded(true);
                    return;
                }

                const masterMap = new Map(layout.stories.map(m => [m.id, m as any]));
                const hist = JSON.parse(localStorage.getItem(`watched_history_s${season}`) || '{}');

                const finalNodes = layoutNodes.map(ln => {
                    if (ln.type === 'boardNode') {
                        const master = masterMap.get(ln.story_id);
                        const w = ln.w || 360;
                        const h = ln.h || 240;
                        return {
                            id: ln.id,
                            type: 'boardNode',
                            position: { x: ln.x ?? 0, y: ln.y ?? 0 },
                            width: w, height: h,
                            style: { width: w, height: h },
                            data: { label: master?.label || '', type: 'board', story_id: ln.story_id,
                                content: master?.content || ln.content || '', isAdmin },
                        } as Node<StoryNodeData>;
                    }
                    if (ln.type === 'annotationNode') {
                        return {
                            id: ln.id,
                            type: 'annotationNode',
                            position: { x: ln.x || 0, y: ln.y || 0 },
                            data: {
                                type: 'annotation',
                                story_id: ln.story_id,
                                // 라이브러리에서 고르기 위한 짧은 이름. 편집 폼이 이 값을
                                // 되쓰므로 비워두면 저장할 때 이름이 지워진다.
                                label: masterMap.get(ln.story_id)?.label || '',
                                // 본문은 master 가 정본. 아직 옮겨지지 않은 레이아웃을 위해
                                // 예전 위치(ln.content)로 폴백한다.
                                content: masterMap.get(ln.story_id)?.content || ln.content,
                                isAdmin,
                                onDelete: handleDeleteAnnotation,
                                onUpdate: handleUpdateAnnotation
                            } as StoryNodeData,
                            // 저장된 값을 무시하고 96 으로 고정한다. 예전에 300x200 으로
                            // 저장된 것들이 있어 원보다 박스가 커지고 핸들이 어긋났다.
                            width: 96,
                            height: 96,
                            style: { width: 96, height: 96 }
                        } as Node<StoryNodeData>;
                    }

                    const master = masterMap.get(ln.story_id);
                    const masterData = master || {};

                    // Consistent defaults for migrated data
                    const getMigratedDimensions = (type: string) => {
                        if (type === 'main') return { w: 260, h: 380 };
                        if (type === 'theme') return { w: 320, h: 200 };
                        return { w: 300, h: 200 };
                    };

                    const { w: defW, h: defH } = getMigratedDimensions(masterData.type || 'main');

                    const posX = typeof ln.x === 'number' ? ln.x : 0;
                    const posY = typeof ln.y === 'number' ? ln.y : 0;
                    // Robust fallback: If width/height is missing OR too small (e.g. 0 from bad migration), use default
                    const finalW = (typeof ln.w === 'number' && ln.w > 50) ? ln.w : defW;
                    const finalH = (typeof ln.h === 'number' && ln.h > 50) ? ln.h : defH;

                    return {
                        id: ln.id,
                        type: 'storyNode',
                        position: { x: posX, y: posY },
                        width: finalW,
                        height: finalH,
                        style: { width: finalW, height: finalH },
                        data: {
                            ...masterData,
                            youtubeUrl: masterData.youtube_url,
                            partLabel: masterData.part_label,
                            story_id: ln.story_id,
                            m_x: ln.m_x,
                            m_y: ln.m_y,
                            splitType: ln.splitType || masterData.split_type || 'none', // Load splitType with fallback
                            watched: !!hist[ln.story_id || ln.id],
                            isAdmin,
                            onDelete: handleDeleteAnnotation,
                            onUpdate: handleUpdateAnnotation,
                            onPlayVideo: (url: string) => {
                                const info = getYouTubeInfo(url);
                                if (info) {
                                    setPlayingVideoId(info.id);
                                    setPlayingVideoStart(info.startTime);
                                }
                            },
                            image: masterData.image,   // 상대 키 그대로. 절대 URL 변환은 렌더 시점에.
                            fullVideoUrl: masterData.full_video_url || ''
                        }
                    } as Node<StoryNodeData>;
                });

                setNodes(finalNodes);
                setEdges(layout.edges);
                setIsLoaded(true);
            } catch (err) {
                console.error("Data load error:", err);
                // DO NOT set isLoaded(true) here to prevent auto-syncing an empty/error state
            }
        };
        load();

        const savedMemo = localStorage.getItem('user_story_memo');
        if (savedMemo) setMemoText(savedMemo);
    }, [season, viewType, isAdmin]);

    // Trigger viewport adjustment after data loads to force ReactFlow rendering
    useEffect(() => {
        if (isLoaded && nodes.length > 0) {
            // Use a small delay to ensure ReactFlow has processed the new nodes
            const timer = setTimeout(() => {
                initialFocus();
            }, 100);
            return () => clearTimeout(timer);
        }
    }, [isLoaded]); // intentionally only depend on isLoaded to fire once per load cycle

    // Save Memo automatically whenever it changes
    useEffect(() => {
        try {
            localStorage.setItem('user_story_memo', memoText);
        } catch (e) {
            console.warn("Failed to save memo to local storage.", e);
        }
    }, [memoText]);

    useEffect(() => {
        if (!isAdmin || !isLoaded) return;
        // Don't auto-save empty layouts right after loading a missing layout
        if (nodes.length === 0 && edges.length === 0) return;

        const timer = setTimeout(() => {
            syncToCloud(nodes, edges);
        }, 2000); // Sync after 2 seconds of inactivity
        return () => clearTimeout(timer);
    }, [nodes, edges, isAdmin, isLoaded]);

    const handleDeleteAnnotation = useCallback((id: string) => {
        setNodes(nds => {
            const up = nds.filter(n => n.id !== id);
            saveLocal(up, edges);
            return up;
        });
    }, [edges, saveLocal]);

    const handleUpdateAnnotation = useCallback((id: string, content: string) => {
        setNodes(nds => {
            const up = nds.map(n => n.id === id ? { ...n, data: { ...n.data, content } } : n);
            saveLocal(up, edges);
            return up;
        });
    }, [edges, saveLocal]);


    // Independent Initial Focus Trigger
    useEffect(() => {
        if (nodes.length > 0 && !isInitialFocusDone.current) {
            isInitialFocusDone.current = true;
            // Small delay to ensure ReactFlow has rendered the nodes
            setTimeout(initialFocus, 300);
        }
    }, [nodes, initialFocus]);

    // Admin Persistence & Auth
    const handleAddStory = () => {
        setFormData({
            label: '',
            type: 'main',
            image: '',
            youtubeUrl: '',
            protagonist: '',
            importance: 0,
            splitType: 'none',
            partLabel: '',
            content: ''
        });
        setEditingNodeId(null);
        setShowForm(true);
    };

    const leaveAdmin = () => {
        api.logout();
        setIsAdmin(false);
        undoStack.current = createUndoStack();
        adminBaseRef.current = null;
        setUndoAvailable(false);
        setNodes(nds => nds.map(n => ({
            ...n,
            data: {
                ...n.data,
                isAdmin: false,
                onDelete: handleDeleteAnnotation,
                onUpdate: handleUpdateAnnotation
            }
        })));
    };

    /**
     * 배치 변경을 버리고 나간다.
     *
     * 편집 중에는 2초 디바운스로 이미 클라우드에 올라가 있다. 그래서 "그냥 저장 안 하고
     * 나가기"는 아무것도 되돌리지 못한다. 관리자로 들어온 시점의 배치를 다시 올려야
     * 실제로 취소가 된다.
     */
    const discardAndLeaveAdmin = async () => {
        const base = adminBaseRef.current;
        if (!confirm(
            "이번 관리자 세션에서 바꾼 배치를 모두 취소하고 나갑니다.\n\n" +
            "주의: 스토리 폼에서 저장한 제목·이미지·영상 링크는 이미 저장돼 있어 되돌아가지 않습니다."
        )) return;

        if (base) {
            setNodes(base.nodes);
            setEdges(base.edges);
            const ok = await syncToCloud(base.nodes, base.edges);
            if (!ok && !confirm("되돌린 배치를 저장하지 못했습니다. 그래도 나갈까요?")) return;
        }
        leaveAdmin();
    };

    /**
     * 관리자 진입은 Info 버튼 롱프레스(1초)뿐이다. 모바일(MobileCanvas)도 같다.
     * 예전에는 우하단에 opacity 0.03 짜리 Shield 를 상시 띄웠는데,
     * hover 가 없는 모바일에서는 "안 보이는데 눌리는 버튼"이라 오탭이 났다.
     * 롱프레스가 발동하면 뒤따르는 click(안내창)은 삼킨다.
     */
    const longPressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
    const longPressFired = useRef(false);

    const startAdminPress = () => {
        longPressFired.current = false;
        longPressTimer.current = setTimeout(() => {
            longPressFired.current = true;
            toggleAdmin();
        }, LONG_PRESS_MS);
    };

    const cancelAdminPress = () => {
        if (longPressTimer.current) clearTimeout(longPressTimer.current);
        longPressTimer.current = null;
    };

    const toggleAdmin = async () => {
        if (isAdmin) {
            const ok = await syncToCloud(nodes, edges);
            if (ok) alert("저장되었습니다.");
            else if (!confirm("저장 실패. 무시하고 나갈까요?")) return;
            leaveAdmin();
        } else {
            const pw = prompt("비밀번호");
            if (!pw) return;

            // Worker가 비밀번호를 검증하고 만료 있는 세션 토큰을 발급한다.
            // 시도 횟수 제한도 Worker 쪽에 있다 (IP당 15분에 10회).
            try {
                await api.login(pw);
            } catch (err) {
                alert(err instanceof Error ? err.message : "인증에 실패했습니다.");
                return;
            }

            setIsAdmin(true);
            setNodes(nds => nds.map(n => ({
                ...n,
                data: {
                    ...n.data,
                    isAdmin: true,
                    onDelete: handleDeleteAnnotation,
                    onUpdate: handleUpdateAnnotation
                }
            })));
        }
    };

    // Flow Callbacks
    const onNodesChange = useCallback((c: NodeChange[]) => {
        // 손을 아직 안 뗐으면 되돌리기 단계를 새로 열지 않는다 (드래그/리사이즈 = 한 단계).
        gestureRef.current = c.some(ch =>
            (ch.type === 'position' && ch.dragging === true) ||
            (ch.type === 'dimensions' && (ch as any).resizing === true)
        );
        setNodes(nds => {
            const up = applyNodeChanges(c, nds) as Node<StoryNodeData>[];

            // Synchronize width/height to style for persistent rendering
            // We must intentionally inspect the changes to capture resize events
            const synchronized = up.map(n => {
                const change = c.find(ch => (ch as any).id === n.id);
                if (change && change.type === 'dimensions' && change.dimensions) {
                    // console.log(`[Resize] Node ${n.id} resized to ${change.dimensions.width}x${change.dimensions.height}`);
                    return {
                        ...n,
                        width: change.dimensions.width,
                        height: change.dimensions.height,
                        style: {
                            ...n.style,
                            width: change.dimensions.width,
                            height: change.dimensions.height
                        }
                    } as Node<StoryNodeData>;
                }
                // Fallback: If style exists but width/height are out of sync (e.g. from drag), sync them if needed relative to style? 
                // Usually ReactFlow handles drag (position), but resize is explicit.
                // Just ensure we keep the style width/height if it exists
                if (n.style?.width && n.style?.height) {
                    return {
                        ...n,
                        width: Number(n.style.width),
                        height: Number(n.style.height)
                    };
                }
                return n;
            });

            // Trigger local save (checks)
            if (isAdmin) saveLocal(synchronized, edges);
            return synchronized;
        });
    }, [edges, isAdmin, saveLocal]);

    const onEdgesChange = useCallback((c: EdgeChange[]) => {
        setEdges(eds => {
            const up = applyEdgeChanges(c, eds);
            if (isAdmin) saveLocal(nodes, up);
            return up;
        });
    }, [nodes, isAdmin, saveLocal]);

    // Proper Cleanup on Node Delete
    const onNodesDelete = useCallback((deletedNodes: Node[]) => {
        if (!isAdmin) return;
        const deletedIds = new Set(deletedNodes.map(n => n.id));
        setEdges(eds => {
            const newEdges = eds.filter(e => !deletedIds.has(e.source) && !deletedIds.has(e.target));
            saveLocal(nodes.filter(n => !deletedIds.has(n.id)), newEdges);
            return newEdges;
        });
    }, [nodes, isAdmin, saveLocal]);

    const onConnect = useCallback((p: Connection) => {
        const edgeColor = '#cbd5e1';
        const newEdge = {
            ...p, id: `e_${Date.now()}`, type: edgeType, animated: true,
            markerEnd: { type: MarkerType.ArrowClosed, color: edgeColor, width: 10, height: 10 },
            style: { strokeWidth: 6, stroke: edgeColor }
        };
        const up = addEdge(newEdge, edges);
        setEdges(up);
        saveLocal(nodes, up);
    }, [nodes, edges, edgeType, saveLocal]);

    const toggleWatch = useCallback((id: string) => {
        setNodes(nds => {
            const targetNode = nds.find(n => n.id === id);
            if (!targetNode) return nds;

            const nw = !targetNode.data.watched;
            const syncId = targetNode.data.story_id;

            if (!isAdmin) {
                const h = JSON.parse(localStorage.getItem(`watched_history_s${season}`) || '{}');
                const storageKey = syncId || id;
                h[storageKey] = nw;
                try {
                    localStorage.setItem(`watched_history_s${season}`, JSON.stringify(h));
                    if (nw) {
                        localStorage.setItem('last_watched_story', JSON.stringify({ id: storageKey, season }));
                    }
                } catch (e) {
                    console.warn("Failed to save watch history due to quota limit.", e);
                }
            }

            return nds.map(n => {
                const isSameStory = syncId && n.data.story_id === syncId;
                const isSameNode = n.id === id;
                if (isSameStory || isSameNode) {
                    return { ...n, data: { ...n.data, watched: nw } };
                }
                return n;
            });
        });
    }, [isAdmin, season]);

    const onNodeClick = useCallback((event: React.MouseEvent, node: Node<StoryNodeData>) => {
        if (!isAdmin) {
            if (node.type === 'storyNode') {
                toggleWatch(node.id);
            }
            return;
        }

        // Unified Editor for both Story and Curation nodes
        setEditingNodeId(node.id);
        setFormData({
            label: node.data.label || (node.type === 'annotationNode' ? 'Curation Note' : ''),
            type: (node.data.type as any) || (node.type === 'annotationNode' ? 'annotation' : 'main'),
            image: node.data.image || '',
            youtubeUrl: node.data.youtubeUrl || '',
            protagonist: node.data.protagonist || '',
            importance: node.data.importance || 0,
            splitType: node.data.splitType || 'none',
            partLabel: node.data.partLabel || '',
            content: node.data.content || '',
            fullVideoUrl: node.data.fullVideoUrl || '',
            story_id: node.data.story_id
        });
        setShowForm(true);
    }, [isAdmin, toggleWatch]);
    const onEdgeClick = useCallback((ev: React.MouseEvent, e: Edge) => {
        if (!isAdmin) return;
        if ((e as Edge & { isVirtual?: boolean }).isVirtual ||
            nodes.some(n => n.type === 'annotationNode' && (n.id === e.source || n.id === e.target))) return;
        if (edgeClickTimeoutRef.current) {
            clearTimeout(edgeClickTimeoutRef.current);
            edgeClickTimeoutRef.current = null;
            return;
        }
        edgeClickTimeoutRef.current = setTimeout(() => {
            setEdges(eds => {
                const up = eds.map(x => x.id === e.id
                    ? { ...x, data: { ...x.data, required: x.data?.required !== true } }
                    : x);
                saveLocal(nodes, up);
                return up;
            });
            edgeClickTimeoutRef.current = null;
        }, 250);
    }, [isAdmin, nodes, saveLocal]);

    const onEdgeDoubleClick = useCallback((ev: React.MouseEvent, e: Edge) => {
        if (!isAdmin) return;
        ev.stopPropagation();
        if (edgeClickTimeoutRef.current) { clearTimeout(edgeClickTimeoutRef.current); edgeClickTimeoutRef.current = null; }
        if (confirm("삭제할까요?")) {
            setEdges(eds => {
                const up = eds.filter(x => x.id !== e.id);
                saveLocal(nodes, up);
                return up;
            });
        }
    }, [isAdmin, nodes, saveLocal]);

    // Admin Form Node Logic
    const [formData, setFormData] = useState<StoryNodeData>({
        label: '',
        type: 'main',
        image: '',
        youtubeUrl: '',
        protagonist: '',
        importance: 0,
        splitType: 'none',
        partLabel: '',
        content: '',
        fullVideoUrl: ''
    });

    const handleSaveNode = async () => {
        // Skip title check for Curation (annotation)
        if (formData.type !== 'annotation' && !formData.label) { alert("제목 입력!"); return; }
        if (formData.type === 'board' && !formData.content?.trim()) { alert("게시판 본문 입력!"); return; }

        const { w, h } = defaultNodeSize(formData.type);

        try {
            let storyId = (formData as any).story_id;

            // id가 있으면 수정, 없으면 생성. Worker가 둘 다 처리한다.
            const saved = await api.saveStory({
                id: editingNodeId && storyId ? storyId : undefined,
                label: formData.label || (formData.type === 'annotation' ? 'Curation Note' : ''),
                type: formData.type,
                image: api.imageKey(formData.image),   // 절대 URL이 섞여도 키로 되돌려 저장
                youtube_url: formData.youtubeUrl || '',
                protagonist: formData.protagonist || '',
                part_label: formData.partLabel || '',
                importance: formData.importance || 0,
                split_type: formData.splitType || 'none',
                full_video_url: formData.fullVideoUrl || '',
                content: formData.content || '',   // 큐레이션 본문의 정본은 master 쪽이다
            });
            storyId = saved.id;

            if (editingNodeId) {
                const up = nodes.map(n => {
                    if (n.id === editingNodeId) {
                        return { ...n, data: { ...n.data, ...formData, story_id: storyId } };
                    }
                    return n;
                });
                setNodes(up);
                const ok = await syncToCloud(up, edges);
                if (ok) alert("저장되었습니다.");
                else alert("클라우드 저장 실패! (로컬에는 저장됨)");
            } else {
                const center = screenToFlowPosition({ x: window.innerWidth / 2, y: window.innerHeight / 2 });
                const newNode: Node<StoryNodeData> = {
                    id: `n_${Date.now()}`,
                    position: { x: center.x - w / 2, y: center.y - h / 2 },
                    data: {
                        ...formData,
                        story_id: storyId,
                        watched: false,
                        isAdmin,
                        onDelete: handleDeleteAnnotation, // Ensure handlers are passed for Curation
                        onUpdate: handleUpdateAnnotation,
                        onPlayVideo: (url: string) => {
                            const info = getYouTubeInfo(url);
                            if (info) {
                                setPlayingVideoId(info.id);
                                setPlayingVideoStart(info.startTime);
                                setPlayingVideoEnd(info.endTime);
                            }
                        }
                    } as StoryNodeData,
                    type: formData.type === 'annotation' ? 'annotationNode' : formData.type === 'board' ? 'boardNode' : 'storyNode',
                    width: w, height: h,
                    style: { width: w, height: h }
                };
                const up = [...nodes, newNode];
                setNodes(up);
                const ok = await syncToCloud(up, edges);
                if (ok) alert("저장되었습니다.");
                else alert("클라우드 저장 실패! (로컬에는 저장됨)");
            }
            setShowForm(false);
            setEditingNodeId(null);
        } catch (err) {
            console.error("Save error:", err);
            alert("저장 중 오류가 발생했습니다.");
        }
    };

    const handleImageUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        if (!file) return;

        setIsUploading(true);
        try {
            // Worker가 R2에 저장하고 키를 돌려준다. formData.image 에는 절대 URL이 아니라
            // 키를 담는다 (D1에 저장되는 값과 동일하게 유지).
            const key = await api.uploadImage(file, season);

            const img = new Image();
            img.onload = () => {
                setFormData(prev => ({ ...prev, image: key, _tempW: img.width, _tempH: img.height } as any));
                setIsUploading(false);
            };
            img.onerror = () => {
                console.error("Image preview load failed");
                setFormData(prev => ({ ...prev, image: key } as any));
                setIsUploading(false);
            };
            img.src = imageUrl(key);

        } catch (err) {
            console.error("Upload error:", err);
            alert(err instanceof Error ? err.message : "이미지 업로드 실패!");
            setIsUploading(false);
        }
    };

    const fetchStorageImages = useCallback(async () => {
        setIsLoadingGallery(true);
        try {
            // Worker가 R2 키 목록을 그대로 돌려준다 ('nodes/2/1769354330180.webp' 형태).
            const keys = await api.fetchImageKeys();
            setStorageImages(keys.map(key => ({ key, name: key.split('/').pop()! })));
        } catch (err) {
            console.error("Failed to fetch images:", err);
        } finally {
            setIsLoadingGallery(false);
        }
    }, []);


    const fetchMasterStories = async () => {
        setIsFetchingMasters(true);
        try {
            const data = await api.fetchAllStories();
            setMasterStories([...data].sort((a, b) => a.label.localeCompare(b.label)));
        } catch (err) {
            console.error("Fetch master stories error:", err);
        } finally {
            setIsFetchingMasters(false);
        }
    };

    /**
     * 선택한 노드(없으면 이 화면 전체)의 크기를 표준 틀로 맞춘다.
     * 한 번의 setNodes라 되돌리기 한 단계로 통째로 취소된다.
     */
    const snapToStandard = useCallback(() => {
        const selected = nodes.filter(n => n.selected);
        const scope = selected.length > 0 ? selected : nodes;
        const scopeLabel = selected.length > 0 ? `선택한 ${selected.length}개 중` : '이 화면의 노드 중';

        const targets = new Set(
            scope
                .filter(n => n.type !== 'annotationNode' && n.type !== 'boardNode')
                .filter(n => STANDARD_SIZE[(n.data.type as string) ?? ''])
                .filter(n => {
                    const std = STANDARD_SIZE[n.data.type as string];
                    return n.width !== std.w || n.height !== std.h;
                })
                .map(n => n.id),
        );

        if (targets.size === 0) {
            alert("맞출 노드가 없습니다. (etc·주석 노드는 표준 크기가 없어 제외됩니다.)");
            return;
        }
        if (!confirm(`${scopeLabel} ${targets.size}개의 크기를 표준 틀로 맞춥니다.\n되돌리기(Ctrl+Z)로 한 번에 취소할 수 있습니다.`)) return;

        setNodes(nds => nds.map(n => {
            if (!targets.has(n.id)) return n;
            const std = STANDARD_SIZE[n.data.type as string];
            return { ...n, width: std.w, height: std.h, style: { ...n.style, width: std.w, height: std.h } };
        }));
    }, [nodes, setNodes]);

    const handleImportMaster = (m: any) => {
        const { w, h } = defaultNodeSize(m.type);
        const center = screenToFlowPosition({ x: window.innerWidth / 2, y: window.innerHeight / 2 });

        const newNode: Node<StoryNodeData> = {
            id: `n_${Date.now()}`,
            position: { x: center.x - w / 2, y: center.y - h / 2 },
            data: {
                label: m.label,
                type: m.type,
                image: m.image,
                youtubeUrl: m.youtube_url,
                fullVideoUrl: m.full_video_url,
                protagonist: m.protagonist,
                partLabel: m.part_label,
                importance: m.importance,
                story_id: m.id,
                watched: false,
                isAdmin,
                splitType: m.split_type || 'none',
                content: m.content || '',
                onDelete: handleDeleteAnnotation,
                onUpdate: handleUpdateAnnotation,
                onPlayVideo: (url: string) => {
                    const info = getYouTubeInfo(url);
                    if (info) {
                        setPlayingVideoId(info.id);
                        setPlayingVideoStart(info.startTime);
                        setPlayingVideoEnd(info.endTime);
                    }
                }
            } as StoryNodeData,
            type: m.type === 'annotation' ? 'annotationNode' : m.type === 'board' ? 'boardNode' : 'storyNode',
            width: w,
            height: h,
            // style이 없으면 ReactFlow가 내용에 맞춰 줄여버린다. 폼으로 만드는 경로와 같아야 한다.
            style: { width: w, height: h }
        };

        setNodes(nds => [...nds, newNode]);
        setShowMasterLibrary(false);
    };

    const isProd = process.env.NODE_ENV === 'production';
    const basePath = isProd ? '/trickcal-story-guide-ember' : '';

    return (
        <div ref={containerRef} className="relative flex flex-col h-screen overflow-hidden bg-slate-900 text-slate-100 font-sans selection:bg-indigo-500/30">
            {/* Navigation block overlay: prevents mouse/drag input during auto-scroll animation */}
            {isNavigating && (
                <div
                    className="absolute inset-0 z-[9999] cursor-wait flex items-center justify-center"
                    style={{ pointerEvents: 'all', background: 'rgba(15, 23, 42, 0.55)', backdropFilter: 'blur(2px)' }}
                    onMouseDown={e => e.preventDefault()}
                    onPointerDown={e => e.preventDefault()}
                    onTouchStart={e => e.preventDefault()}
                >
                    <div className="flex flex-col items-center gap-4">
                        <div className="relative">
                            <div className="w-16 h-16 border-4 border-indigo-500/20 rounded-full" />
                            <div className="absolute inset-0 w-16 h-16 border-4 border-transparent border-t-indigo-400 border-r-indigo-400/50 rounded-full animate-spin" style={{ filter: 'drop-shadow(0 0 8px rgba(129, 140, 248, 0.6))' }} />
                        </div>
                        <span className="text-sm font-bold text-slate-200 tracking-widest uppercase animate-pulse">이동 중...</span>
                    </div>
                </div>
            )}
            <div
                className="absolute inset-0 pointer-events-none z-0"
                style={{
                    backgroundImage: `url(${basePath}/images/background.jpg)`,
                    backgroundSize: 'cover',
                    backgroundPosition: 'center',
                    opacity: 0.2
                }}
            />

            <header className="bg-slate-900/80 backdrop-blur-xl border-b border-slate-800 p-2 md:p-3 flex flex-col md:flex-row items-center justify-between gap-3 md:gap-4 z-50">
                {/* Top Row: Icon Buttons & Selectors */}
                <div className="flex items-center justify-between w-full md:w-auto gap-2 shrink-0">
                    {/* Left Group */}
                    <div className="flex items-center gap-1.5 md:gap-2">
                        <button
                            onClick={() => {
                                if (longPressFired.current) { longPressFired.current = false; return; }
                                setShowInfo(true);
                            }}
                            onPointerDown={startAdminPress}
                            onPointerUp={cancelAdminPress}
                            onPointerLeave={cancelAdminPress}
                            onPointerCancel={cancelAdminPress}
                            onContextMenu={e => e.preventDefault()}
                            className={`p-2 md:p-2.5 rounded-xl transition-all border select-none relative ${hasNewUpdate
                                ? 'bg-lime-500/20 border-lime-500/50 text-lime-400 shadow-[0_0_15px_rgba(163,230,53,0.3)]'
                                : 'bg-slate-800/80 hover:bg-slate-700 text-slate-400 hover:text-indigo-400 border-slate-700'
                                }`}
                            title="가이드 안내"
                            data-tutorial="info"
                            data-tutorial-label="가이드 정보 · 업데이트 노트"
                        >
                            <Info size={16} className="md:w-[18px] md:h-[18px]" />
                            {hasNewUpdate && (
                                <span className="absolute -top-1 -right-1 w-2 h-2 bg-lime-500 rounded-full border border-slate-900 animate-bounce" />
                            )}
                        </button>

                        <button
                            onClick={onToggleView}
                            className="p-2 md:p-2.5 bg-slate-800/80 hover:bg-slate-700 text-slate-400 hover:text-indigo-400 rounded-xl border border-slate-700 transition-all shrink-0"
                            title="Mobile View"
                            data-tutorial="mobile"
                            data-tutorial-label="모바일 뷰로 전환"
                        >
                            <Smartphone size={16} className="md:w-[18px] md:h-[18px]" />
                        </button>

                        <button
                            onClick={() => setShowFanGames(true)}
                            className="p-2 md:p-2.5 bg-slate-800/80 hover:bg-slate-700 text-slate-400 hover:text-indigo-400 rounded-xl border border-slate-700 transition-all active:scale-95 shrink-0"
                            title="팬게임"
                            data-tutorial="fangames"
                            data-tutorial-label="팬게임 사이트 모음"
                        >
                            <Gamepad2 size={16} className="md:w-[18px] md:h-[18px]" />
                        </button>

                        {isAdmin && (
                            <div className="flex items-center gap-1.5 md:gap-2 border-l border-slate-700 pl-2">
                                <button
                                    onClick={handleUndo}
                                    disabled={!undoAvailable}
                                    className="p-2 bg-slate-700/80 hover:bg-slate-600 disabled:opacity-25 disabled:hover:bg-slate-700/80 disabled:cursor-not-allowed text-white rounded-xl border border-slate-500/30 shadow-sm transition-all flex items-center active:scale-95"
                                    title="되돌리기 (Ctrl+Z) — 배치만 되돌립니다"
                                >
                                    <RotateCcw size={16} className="md:w-[18px] md:h-[18px]" />
                                </button>
                                <button
                                    onClick={handleAddStory}
                                    className="p-2 bg-indigo-600/80 hover:bg-indigo-600 text-white rounded-xl border border-indigo-400/30 shadow-sm shadow-indigo-500/10 transition-all flex items-center gap-1 active:scale-95 group"
                                    title="새 스토리 추가"
                                >
                                    <Plus size={16} className="md:w-[18px] md:h-[18px] group-hover:scale-110 transition-transform" />
                                </button>
                                <button
                                    onClick={snapToStandard}
                                    className="p-2 bg-slate-700/80 hover:bg-slate-600 text-white rounded-xl border border-slate-500/30 shadow-sm transition-all flex items-center active:scale-95"
                                    title="표준 크기로 맞추기 — 선택한 노드(없으면 전체)를 타입별 표준 틀 크기로"
                                >
                                    <Frame size={16} className="md:w-[18px] md:h-[18px]" />
                                </button>
                                <button
                                    onClick={discardAndLeaveAdmin}
                                    className="p-2 bg-rose-600/20 hover:bg-rose-600 text-rose-400 hover:text-white rounded-xl border border-rose-500/30 transition-all flex items-center active:scale-95"
                                    title="변경 취소하고 나가기 — 관리자로 들어온 시점의 배치로 되돌립니다"
                                >
                                    <X size={16} className="md:w-[18px] md:h-[18px]" />
                                </button>
                            </div>
                        )}
                    </div>

                    {/* Right Group (Selectors - Visible on small screens) */}
                    <div className="flex md:hidden items-center gap-1.5">
                        <select
                            value={importanceFilter}
                            onChange={(e) => setImportanceFilter(Number(e.target.value) as 0 | 1 | 2)}
                            className="bg-slate-800 border border-slate-700 rounded-xl px-2 py-2 text-[10px] font-bold text-slate-100 outline-none"
                        >
                            <option value={0} className="bg-slate-900">필터: 모두</option>
                            <option value={1} className="bg-slate-900">필터: 권장</option>
                            <option value={2} className="bg-slate-900">필터: 압축</option>
                        </select>
                        <select
                            value={viewType}
                            onChange={(e) => setViewType(e.target.value as any)}
                            className="bg-slate-800 border border-slate-700 rounded-xl px-2 py-2 text-[10px] font-bold text-slate-100 outline-none"
                        >
                            <option value="release">순서: 출시</option>
                            <option value="recommended">순서: 추천</option>
                            <option value="elflix">순서: ELFLIX</option>
                        </select>
                        <select
                            value={season}
                            onChange={e => setSeason(Number(e.target.value))}
                            className="bg-slate-800 border border-slate-700 rounded-xl px-2 py-2 text-[10px] font-bold text-slate-100 outline-none"
                        >
                            <option value={1}>시즌: 1</option>
                            <option value={2}>시즌: 2</option>
                            <option value={3}>시즌: 3</option>
                            <option value={4}>시즌: 4</option>
                        </select>
                    </div>
                </div>

                {/* Search Bar Row (Middle on Desktop) */}
                <div className="flex items-center gap-2 w-full md:w-auto md:flex-1 md:justify-center order-2 md:order-none">
                    <button
                        onClick={goToLastWatched}
                        className="p-2 md:p-2.5 bg-slate-800/80 hover:bg-slate-700 text-slate-400 hover:text-indigo-400 rounded-xl border border-slate-700 transition-all active:scale-95 group shadow-sm flex items-center justify-center shrink-0"
                        title="마지막으로 본 스토리로 이동"
                        data-tutorial="pin"
                        data-tutorial-label="마지막으로 본 스토리로 이동"
                    >
                        <MapPin size={16} className="md:w-[18px] md:h-[18px] group-hover:animate-bounce" />
                    </button>
                    <div className="flex-1 md:flex-none flex items-center bg-slate-800/80 rounded-xl px-3 md:px-4 border border-slate-700 transition-all backdrop-blur-sm group overflow-hidden" data-tutorial="search" data-tutorial-label="스토리 제목 검색">
                        <Search className="text-slate-400 group-focus-within:text-indigo-400 shrink-0 md:w-[18px] md:h-[18px]" size={16} />
                        <input type="text" placeholder="검색..." value={searchQuery} onChange={e => setSearchQuery(e.target.value)} className="bg-transparent border-none py-1.5 md:py-2 px-2 md:px-3 outline-none w-full md:w-64 lg:w-80 text-xs md:text-sm" />
                        {searchQuery && <button onClick={() => setSearchQuery('')} className="text-slate-500 hover:text-white mr-1 text-sm">✕</button>}
                    </div>

                    <button
                        onClick={() => setShowMemo(true)}
                        className={`p-2 md:p-2.5 rounded-xl border transition-all active:scale-95 group shrink-0 ${memoText.trim()
                            ? 'bg-indigo-600 border-indigo-400 text-white shadow-lg'
                            : 'bg-slate-800/80 border-slate-700 text-slate-400 hover:text-indigo-400 hover:bg-slate-700'
                            }`}
                        title="메모장 열기"
                        data-tutorial="memo"
                        data-tutorial-label="메모장"
                    >
                        <StickyNote size={16} className="md:w-[18px] md:h-[18px]" />
                    </button>

                    {matchedNodeIds.length > 0 && (
                        <div className="flex items-center bg-slate-800/80 rounded-xl px-2.5 py-1 border border-slate-700 text-[10px] md:text-xs font-medium gap-2 shrink-0">
                            <span>{currentSearchIndex + 1}/{matchedNodeIds.length}</span>
                            <div className="flex gap-1 border-l border-slate-700 pl-2">
                                <button onClick={() => navigateSearch('prev')}><ChevronLeft size={14} /></button>
                                <button onClick={() => navigateSearch('next')}><ChevronRight size={14} /></button>
                            </div>
                        </div>
                    )}
                </div>

                {/* Right Container (Desktop only) */}
                <div className="hidden md:flex items-center gap-3">
                    <select
                        value={importanceFilter}
                        onChange={(e) => setImportanceFilter(Number(e.target.value) as 0 | 1 | 2)}
                        className="bg-slate-800 border border-slate-700 rounded-xl px-4 py-2 text-sm font-bold text-slate-100 outline-none cursor-pointer transition-all hover:bg-slate-700"
                        data-tutorial="filter"
                        data-tutorial-label={`중요도별 필터링\n- 모두: 모든 스토리 (제일 추천드립니다)\n- 권장: 원활한 메인 스토리 진행을 위한 떡밥, 변화 위주\n- 압축: 핵심 위주로 진도만 따라잡기 (추천 X)`}
                    >
                        <option value={0} className="bg-slate-900">필터: 모두</option>
                        <option value={1} className="bg-slate-900">필터: 권장</option>
                        <option value={2} className="bg-slate-900">필터: 압축</option>
                    </select>
                    <select
                        value={viewType}
                        onChange={(e) => setViewType(e.target.value as any)}
                        className="bg-slate-800 border border-slate-700 rounded-xl px-4 py-2 text-sm font-bold text-slate-100 outline-none cursor-pointer transition-all hover:bg-slate-700"
                        data-tutorial="order"
                        data-tutorial-label="출시순 / 추천순 / ELFLIX 변경"
                    >
                        <option value="release" className="bg-slate-900">순서: 출시</option>
                        <option value="recommended" className="bg-slate-900">순서: 추천</option>
                        <option value="elflix" className="bg-slate-900">순서: ELFLIX</option>
                    </select>
                    <select
                        value={season}
                        onChange={e => setSeason(Number(e.target.value))}
                        className="bg-slate-800 border border-slate-700 rounded-xl px-4 py-2 text-sm font-bold text-slate-100 outline-none cursor-pointer transition-all hover:bg-slate-700"
                        data-tutorial="season"
                        data-tutorial-label="시즌 변경"
                    >
                        <option value={1}>시즌: 1</option>
                        <option value={2}>시즌: 2</option>
                        <option value={3}>시즌: 3</option>
                        <option value={4}>시즌: 4</option>
                    </select>
                </div>

            </header >

            <main className="flex-grow bg-transparent z-10 relative">
                <ReactFlow
                    nodes={displayNodes} edges={displayEdges}
                    onNodesChange={onNodesChange} onEdgesChange={onEdgesChange}
                    onNodesDelete={onNodesDelete}
                    onConnect={onConnect} onEdgeClick={onEdgeClick} onEdgeDoubleClick={onEdgeDoubleClick}
                    nodeTypes={nodeTypes}
                    edgeTypes={edgeTypes}
                    onNodeClick={(e, node) => onNodeClick(e, node)}
                    minZoom={fromDisplayZoom(0.6)} maxZoom={fromDisplayZoom(1.5)}
                    panOnScroll={false} zoomOnScroll={false} zoomOnPinch={false} zoomOnDoubleClick={false}
                    preventScrolling={true}
                    deleteKeyCode={isAdmin ? ["Delete", "Backspace"] : null}
                    snapToGrid={true}
                    snapGrid={[20, 20]}
                    connectionLineType={ConnectionLineType.Step}
                    connectionMode={ConnectionMode.Loose}
                    nodesDraggable={isAdmin}
                    translateExtent={translateExtent}
                >
                    <Background color="#1e293b" gap={20} />

                    <CentralDivider />

                    <Panel position="bottom-left" className="mb-6 ml-6 flex flex-col gap-3">
                        <ZoomControl onReset={resetView} />
                        {isAdmin && <div className="rounded-lg bg-slate-900/90 px-3 py-2 text-xs text-slate-200">연결선 클릭: 점선 ↔ 필수 실선 · 더블클릭: 삭제</div>}
                    </Panel>
                </ReactFlow>
            </main>

            {
                isPlayingVideoId && (
                    <div className="fixed inset-0 bg-black/95 backdrop-blur-xl z-[200] flex items-center justify-center p-4">
                        <div className={`fixed top-14 right-4 z-[220] flex gap-3 transition-opacity duration-500 ${isModalFullscreen ? 'opacity-0 hover:opacity-100' : 'opacity-50 hover:opacity-100'}`}>
                            <button
                                onClick={() => setIsModalFullscreen(!isModalFullscreen)}
                                className="bg-white/5 hover:bg-white/10 p-2.5 rounded-2xl border border-white/5 text-white/40 hover:text-white transition-all backdrop-blur-md"
                            >
                                {isModalFullscreen ? <Minimize2 size={24} /> : <Maximize2 size={24} />}
                            </button>
                            <button
                                onClick={() => (setPlayingVideoId(null), setPlayingVideoStart(0), setPlayingVideoEnd(0), setIsModalFullscreen(false))}
                                className="bg-rose-500/10 hover:bg-rose-500/30 p-2.5 rounded-2xl border border-rose-500/10 text-rose-500/40 hover:text-rose-500 transition-all backdrop-blur-md"
                            >
                                <X size={24} />
                            </button>
                        </div>
                        <div className={`relative bg-black shadow-2xl overflow-hidden transition-all duration-500 ${isModalFullscreen ? 'w-full h-full' : 'w-full max-w-5xl aspect-video rounded-3xl border border-white/10'}`}>
                            {isPlayingVideoId && (
                                <YouTubeEmbed
                                    videoId={isPlayingVideoId}
                                    startTime={playingVideoStart}
                                    endTime={playingVideoEnd}
                                    className="w-full h-full"
                                    onClose={() => (setPlayingVideoId(null), setPlayingVideoStart(0), setPlayingVideoEnd(0), setIsModalFullscreen(false))}
                                />
                            )}
                        </div>
                        {!isModalFullscreen && <div className="absolute inset-0 -z-10" onClick={() => (setPlayingVideoId(null), setPlayingVideoStart(0), setPlayingVideoEnd(0))} />}
                    </div>
                )
            }

            {/* Storage Gallery Modal */}
            {showGallery && (
                <div className="fixed inset-0 bg-black/90 backdrop-blur-2xl z-[300] flex items-center justify-center p-6">
                    <div className="bg-slate-900 border border-slate-700 rounded-3xl w-full max-w-4xl max-h-[85vh] shadow-2xl overflow-hidden flex flex-col">
                        <header className="p-5 border-b border-slate-800 flex items-center justify-between bg-slate-800/50">
                            <div className="flex items-center gap-3">
                                <div className="p-2 bg-indigo-500/20 rounded-lg text-indigo-400">
                                    <ImageIcon size={20} />
                                </div>
                                <div>
                                    <h3 className="font-bold text-slate-100 italic tracking-tight">STORAGE GALLERY</h3>
                                    <p className="text-[10px] text-slate-500 font-bold uppercase tracking-widest">Select from existing S3 images</p>
                                </div>
                            </div>
                            <button onClick={() => setShowGallery(false)} className="text-slate-500 hover:text-white transition-colors">
                                <X size={24} />
                            </button>
                        </header>

                        <div className="flex-grow overflow-y-auto p-6 custom-scrollbar bg-slate-950/20">
                            <div className="flex items-center gap-2 mb-6 p-1 bg-slate-800/50 rounded-2xl w-fit border border-slate-700/50">
                                {['all', '1', '2', '3', '4'].map((f) => (
                                    <button
                                        key={f}
                                        onClick={() => setGalleryFolder(f)}
                                        className={`px-4 py-2 rounded-xl text-[10px] font-black transition-all uppercase tracking-widest ${galleryFolder === f
                                            ? 'bg-indigo-600 text-white shadow-lg'
                                            : 'text-slate-500 hover:text-slate-300'
                                            }`}
                                    >
                                        {f === 'all' ? '전체' : `Season ${f}`}
                                    </button>
                                ))}
                            </div>

                            {isLoadingGallery ? (
                                <div className="h-64 flex flex-col items-center justify-center gap-4 text-slate-500">
                                    <div className="w-10 h-10 border-4 border-indigo-500 border-t-transparent rounded-full animate-spin" />
                                    <p className="text-xs font-bold animate-pulse uppercase tracking-widest">Fetching Assets...</p>
                                </div>
                            ) : storageImages.length === 0 ? (
                                <div className="h-64 flex flex-col items-center justify-center gap-2 text-slate-500">
                                    <Info size={40} className="opacity-20" />
                                    <p className="text-sm font-bold opacity-40">저장된 이미지가 없습니다.</p>
                                </div>
                            ) : (
                                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4">
                                    {storageImages
                                        .filter(img => galleryFolder === 'all' || img.key.startsWith(`nodes/${galleryFolder}/`))
                                        .map((img, idx) => {
                                            const publicUrl = imageUrl(img.key);
                                            return (
                                                <button
                                                    key={idx}
                                                    onClick={() => {
                                                        setFormData(prev => ({ ...prev, image: img.key }));
                                                        setShowGallery(false);
                                                    }}
                                                    className="group relative aspect-[3/4] bg-slate-800 rounded-xl overflow-hidden border border-slate-700 hover:border-indigo-500 transition-all hover:shadow-2xl hover:shadow-indigo-500/20"
                                                >
                                                    <img src={publicUrl} className="w-full h-full object-cover transition-transform duration-500 group-hover:scale-110" alt={img.name} loading="lazy" />
                                                    <div className="absolute inset-x-0 bottom-0 p-3 bg-gradient-to-t from-black/90 to-transparent">
                                                        <p className="text-[9px] font-mono text-white/50 truncate mb-1">{img.name}</p>
                                                        <span className="text-[10px] font-black bg-indigo-500 text-white px-2 py-0.5 rounded-full uppercase tracking-tighter">Season {img.key.split('/')[1]}</span>
                                                    </div>
                                                    <div className="absolute inset-0 bg-indigo-600/0 group-hover:bg-indigo-600/30 transition-all flex items-center justify-center">
                                                        <div className="w-10 h-10 rounded-full bg-indigo-500 text-white flex items-center justify-center opacity-0 group-hover:opacity-100 scale-90 group-hover:scale-100 transition-all shadow-2xl">
                                                            <Plus size={24} />
                                                        </div>
                                                    </div>
                                                </button>
                                            );
                                        })}
                                </div>
                            )}
                        </div>
                        <footer className="p-4 bg-slate-900 border-t border-slate-800 flex justify-end">
                            <button onClick={() => setShowGallery(false)} className="px-8 py-3 bg-slate-800 hover:bg-slate-700 text-slate-300 font-black rounded-xl transition-all text-[10px] uppercase tracking-widest border border-slate-700">
                                Close Gallery
                            </button>
                        </footer>
                    </div>
                </div>
            )}

            {showMasterLibrary && (
                <div className="fixed inset-0 bg-black/90 backdrop-blur-2xl z-[300] flex items-center justify-center p-6">
                    <div className="bg-slate-900 border border-slate-700 rounded-3xl w-full max-w-4xl max-h-[85vh] shadow-2xl overflow-hidden flex flex-col">
                        <header className="p-5 border-b border-slate-800 flex flex-col gap-4 bg-slate-800/50">
                            <div className="flex items-center justify-between">
                                <div className="flex items-center gap-3">
                                    <div className="p-2 bg-indigo-500/20 rounded-lg text-indigo-400">
                                        <Library size={20} />
                                    </div>
                                    <div>
                                        <h3 className="font-bold text-slate-100 italic tracking-tight">MASTER STORY LIBRARY</h3>
                                        <p className="text-[10px] text-slate-500 font-bold uppercase tracking-widest">Select an existing story to import</p>
                                    </div>
                                </div>
                                <button onClick={() => setShowMasterLibrary(false)} className="text-slate-500 hover:text-white transition-colors">
                                    <X size={24} />
                                </button>
                            </div>

                            <div className="flex bg-slate-950/50 p-1 rounded-xl border border-slate-800">
                                {(['main', 'theme', 'etc', 'special', 'annotation', 'board'] as const).map((cat) => (
                                    <button
                                        key={cat}
                                        onClick={() => setLibraryCategory(cat)}
                                        className={`flex-1 py-3 text-[10px] font-black uppercase tracking-widest rounded-lg transition-all ${libraryCategory === cat
                                            ? 'bg-indigo-600 text-white shadow-lg'
                                            : 'text-slate-500 hover:text-slate-300'
                                            }`}
                                    >
                                        {cat === 'main' ? '메인' :
                                            cat === 'theme' ? '테마' :
                                                cat === 'etc' ? '기타' :
                                                    cat === 'special' ? '특수' : cat === 'board' ? '게시판' : '큐레이션'}
                                    </button>
                                ))}
                            </div>

                            {/* Library Search Input */}
                            <div className="relative mt-2">
                                <Search className="absolute left-4 top-1/2 -translate-y-1/2 text-slate-500" size={16} />
                                <input
                                    type="text"
                                    placeholder="도서관 내 제목 또는 주인공 검색..."
                                    value={masterSearchQuery}
                                    onChange={e => setMasterSearchQuery(e.target.value)}
                                    className="w-full bg-slate-950/50 border border-slate-700 rounded-xl py-3 pl-12 pr-4 text-sm outline-none focus:ring-2 focus:ring-indigo-500/50 transition-all text-slate-200"
                                />
                                {masterSearchQuery && (
                                    <button
                                        onClick={() => setMasterSearchQuery('')}
                                        className="absolute right-4 top-1/2 -translate-y-1/2 text-slate-500 hover:text-white"
                                    >
                                        ✕
                                    </button>
                                )}
                            </div>
                        </header>

                        <div className="flex-grow overflow-y-auto p-6 custom-scrollbar bg-slate-950/20">
                            {isFetchingMasters ? (
                                <div className="h-64 flex flex-col items-center justify-center gap-4 text-slate-500">
                                    <div className="w-10 h-10 border-4 border-indigo-500 border-t-transparent rounded-full animate-spin" />
                                    <p className="text-xs font-bold animate-pulse uppercase tracking-widest">Loading Library...</p>
                                </div>
                            ) : filteredMasterStories.length === 0 ? (
                                <div className="h-64 flex flex-col items-center justify-center gap-2 text-slate-500">
                                    <Library size={40} className="opacity-20" />
                                    <p className="text-sm font-bold opacity-40">
                                        {masterSearchQuery ? '검색 결과가 없습니다.' : '이 카테고리에 마스터 노드가 없습니다.'}
                                    </p>
                                </div>
                            ) : (
                                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4">
                                    {filteredMasterStories.map((m) => (
                                        <button
                                            key={m.id}
                                            onClick={() => handleImportMaster(m)}
                                            className="group relative aspect-[3/4] bg-slate-800 rounded-xl overflow-hidden border border-slate-700 hover:border-indigo-500 transition-all hover:shadow-2xl hover:shadow-indigo-500/20"
                                        >
                                        {m.type === 'board' ? (
                                            <div className="h-full p-4 bg-sky-950 text-left text-sky-100 whitespace-pre-wrap break-words overflow-hidden">
                                                <div className="font-bold mb-2">{m.label}</div>
                                                <div className="text-xs line-clamp-8">{m.content}</div>
                                            </div>
                                        ) : m.image ? (
                                                <img src={imageUrl(m.image)} className="w-full h-full object-cover transition-transform duration-500 group-hover:scale-110" alt={m.label} loading="lazy" />
                                            ) : (
                                                <div className="w-full h-full flex items-center justify-center bg-slate-700/30">
                                                    <ImageIcon size={32} className="text-slate-600" />
                                                </div>
                                            )}
                                            <div className="absolute inset-x-0 bottom-0 p-3 bg-gradient-to-t from-black/95 via-black/70 to-transparent">
                                                <p className="text-[10px] font-bold text-white truncate mb-1">{m.label}</p>
                                                <div className="flex items-center gap-2">
                                                    <span className={`text-[8px] font-black px-1.5 py-0.5 rounded-md uppercase tracking-tighter ${m.type === 'main' ? 'bg-indigo-500/80 text-white' :
                                                        m.type === 'theme' ? 'bg-amber-500/80 text-white' :
                                                            m.type === 'theme_x' ? 'bg-rose-600/90 text-white shadow-lg shadow-rose-500/20' :
                                                                m.type === 'theme_now' ? 'bg-indigo-600/90 text-white shadow-lg shadow-indigo-500/20' : (
                                                                    getSpecialStoryType(m.type)?.pill ??
                                                                        (m.type === 'annotation' ? 'bg-orange-600 text-white' :
                                                                            'bg-emerald-500/80 text-white'))
                                                        }`}>
                                                        {m.type === 'theme_x' ? '테마(미개봉)' :
                                                            m.type === 'theme_now' ? '테마(상영중)' : getSpecialStoryType(m.type)?.label ?? m.type}
                                                    </span>
                                                </div>
                                            </div>
                                            <div className="absolute inset-0 bg-indigo-600/0 group-hover:bg-indigo-600/30 transition-all flex items-center justify-center">
                                                <div className="w-10 h-10 rounded-full bg-indigo-500 text-white flex items-center justify-center opacity-0 group-hover:opacity-100 scale-90 group-hover:scale-100 transition-all shadow-2xl">
                                                    <Plus size={24} />
                                                </div>
                                            </div>
                                        </button>
                                    ))}
                                </div>
                            )}
                        </div>
                        <footer className="p-4 bg-slate-900 border-t border-slate-800 flex justify-end">
                            <button onClick={() => setShowMasterLibrary(false)} className="px-8 py-3 bg-slate-800 hover:bg-slate-700 text-slate-300 font-black rounded-xl transition-all text-[10px] uppercase tracking-widest border border-slate-700">
                                Close Library
                            </button>
                        </footer>
                    </div>
                </div>
            )}

            {/* Admin Form Modal */}
            {
                showForm && (
                    <div className="fixed inset-0 bg-black/80 backdrop-blur-md z-[100] flex items-center justify-center p-4">
                        <div className={`bg-slate-900 border border-slate-700 rounded-3xl w-full ${formData.type === 'annotation' || formData.type === 'board' ? 'max-w-3xl' : 'max-w-lg'} shadow-2xl overflow-hidden animate-in zoom-in-95 duration-200`}>
                            <header className="p-5 border-b border-slate-800 flex items-center justify-between bg-slate-800/50">
                                <div className="flex items-center gap-2 text-indigo-400 font-bold">
                                    <Shield size={20} />
                                    <span>{editingNodeId ? '노드 데이터 수정' : '새 스토리 노드 추가'}</span>
                                </div>
                                <button onClick={() => setShowForm(false)} className="text-slate-500 hover:text-white transition-colors">
                                    <X size={24} />
                                </button>
                            </header>

                            <div className="p-6 flex flex-col gap-5 max-h-[80vh] overflow-y-auto custom-scrollbar text-slate-200">
                                {/* Always visible: Type & Title */}
                                <div className="grid grid-cols-2 gap-4">
                                    <div className="flex flex-col gap-1.5">
                                        <label className="text-[10px] uppercase tracking-wider font-bold text-slate-500 ml-1">스토리 타입</label>
                                        <select value={formData.type} onChange={e => setFormData({ ...formData, type: e.target.value as any })}
                                            className="w-full bg-slate-800 border border-slate-700 rounded-xl px-4 py-3 outline-none focus:ring-2 focus:ring-indigo-500/50 transition-all font-bold">
                                            <option value="main">메인스토리</option>
                                            <option value="theme">테마극장</option>
                                            <option value="theme_x">테마극장(미개봉)</option>
                                            <option value="theme_now">테마극장(상영중)</option>
                                            <option value="etc">사복/기타</option>
                                            <option value="eternal">영원살이</option>
                                            <option value="frontier">프론티어</option>
                                            <option value="unwanted_exam">원치않는 시험</option>
                                            <option value="flickering_light">깜빡이는 빛무리</option>
                                            <option value="dimension_ruler">차원의 패자</option>
                                            <option value="silver_life">은은히 빛나는 은생</option>
                                            <option value="annotation">큐레이션</option>
                                            <option value="board">게시판 (PC 전용)</option>
                                        </select>
                                    </div>
                                    <div className="flex flex-col gap-1.5">
                                        <label className="text-[10px] uppercase tracking-wider font-bold text-slate-500 ml-1">{formData.type === 'board' ? '게시판 제목' : '스토리 제목'}</label>
                                        <input type="text" value={formData.label || ''} onChange={e => setFormData({ ...formData, label: e.target.value })}
                                            className="w-full bg-slate-800 border border-slate-700 rounded-xl px-4 py-3 outline-none focus:ring-2 focus:ring-indigo-500/50 transition-all font-bold"
                                            placeholder="제목 입력" />
                                    </div>
                                </div>

                                {formData.type !== 'annotation' && formData.type !== 'board' ? (
                                    <>
                                        {/* Image Attachment Section */}
                                        <div className="flex flex-col gap-3 p-5 bg-slate-800/50 border border-slate-700 rounded-3xl">
                                            <div className="flex items-center justify-between ml-1">
                                                <label className="text-[10px] uppercase tracking-wider font-bold text-slate-500">이미지 설정 (실제 비율 미리보기)</label>
                                                <button
                                                    onClick={() => setShowGallery(true)}
                                                    className="text-[10px] font-black text-indigo-400 hover:text-indigo-300 transition-all flex items-center gap-1.5"
                                                >
                                                    <Library size={14} /> 라이브러리 열기
                                                </button>
                                            </div>

                                            <div className="flex flex-col gap-4">
                                                <div
                                                    className={`relative bg-slate-900 border border-slate-700 rounded-2xl overflow-hidden group shadow-2xl mx-auto transition-all duration-500 flex items-center justify-center
                                                        ${formData.type === 'main' ? 'w-[200px] h-[318px]' :
                                                            formData.type === 'theme' ? 'w-full aspect-[2/1]' :
                                                                'w-full aspect-[3/2]'}`}
                                                >
                                                    {formData.image ? (
                                                        <>
                                                            <img
                                                                src={imageUrl(formData.image)}
                                                                className="w-full h-full object-contain bg-black/40"
                                                                alt="Preview"
                                                            />
                                                            <div className="absolute inset-0 bg-black/60 opacity-0 group-hover:opacity-100 transition-all flex flex-col items-center justify-center gap-2 backdrop-blur-sm">
                                                                <label className="px-6 py-2 bg-white text-slate-900 rounded-full text-[11px] font-black hover:scale-105 transition-all shadow-xl cursor-pointer">
                                                                    배경 이미지 변경
                                                                    <input type="file" className="hidden" onChange={handleImageUpload} accept="image/*" />
                                                                </label>
                                                                {formData.image && (
                                                                    <a
                                                                        href={imageUrl(formData.image)}
                                                                        target="_blank"
                                                                        rel="noopener noreferrer"
                                                                        className="text-[10px] text-white/60 hover:text-white underline font-bold"
                                                                    >
                                                                        원본 파일 보기
                                                                    </a>
                                                                )}
                                                            </div>
                                                        </>
                                                    ) : (
                                                        <div className="flex flex-col items-center gap-3 text-slate-600">
                                                            <ImageIcon size={48} className="opacity-20 translate-y-2" />
                                                            <p className="text-[11px] font-black uppercase tracking-widest opacity-40">No Image</p>
                                                            <label className="mt-2 text-center px-6 py-2 bg-indigo-500/10 hover:bg-indigo-500/20 text-indigo-400 border border-indigo-500/20 rounded-full text-[10px] font-black transition-all cursor-pointer">
                                                                이미지 업로드
                                                                <input type="file" className="hidden" onChange={handleImageUpload} accept="image/*" />
                                                            </label>
                                                        </div>
                                                    )}
                                                    {isUploading && (
                                                        <div className="absolute inset-0 bg-black/60 flex items-center justify-center backdrop-blur-sm">
                                                            <div className="w-8 h-8 border-4 border-indigo-500 border-t-transparent rounded-full animate-spin" />
                                                        </div>
                                                    )}
                                                </div>

                                                <div className="flex flex-col gap-1.5 p-3 bg-slate-950/40 rounded-xl border border-slate-700/50">
                                                    <label className="text-[9px] text-slate-500 font-black ml-1 uppercase tracking-tighter">Image Path / URL</label>
                                                    <input
                                                        type="text"
                                                        value={formData.image || ''}
                                                        onChange={(e) => setFormData({ ...formData, image: e.target.value })}
                                                        className="w-full bg-transparent border-none px-1 text-xs outline-none focus:ring-0 font-mono text-slate-400"
                                                        placeholder="이미지 경로 또는 URL 직접 입력..."
                                                    />
                                                </div>
                                            </div>
                                        </div>

                                        <div className="grid grid-cols-2 gap-4">
                                            <div className="flex flex-col gap-1.5">
                                                <label className="text-[10px] uppercase tracking-wider font-bold text-slate-500 ml-1">유튜브 PV 링크</label>
                                                <input type="text" value={formData.youtubeUrl || ''} onChange={e => setFormData({ ...formData, youtubeUrl: e.target.value })}
                                                    className="w-full bg-slate-800 border border-slate-700 rounded-xl px-4 py-3 outline-none focus:ring-2 focus:ring-indigo-500/50 transition-all text-xs font-mono"
                                                    placeholder="PV 영상 https://youtube.com/..." />
                                            </div>
                                            <div className="flex flex-col gap-1.5">
                                                <label className="text-[10px] uppercase tracking-wider font-bold text-slate-500 ml-1">전체 다시보기 (테마X 전용)</label>
                                                <input type="text" value={formData.fullVideoUrl || ''} onChange={e => setFormData({ ...formData, fullVideoUrl: e.target.value })}
                                                    className={`w-full bg-slate-800 border ${formData.type === 'theme_x' ? 'border-rose-500/50' : 'border-slate-700'} rounded-xl px-4 py-3 outline-none focus:ring-2 focus:ring-rose-500/30 transition-all text-xs font-mono`}
                                                    placeholder="풀버전 https://youtube.com/..." />
                                            </div>
                                            <div className="flex flex-col gap-1.5">
                                                <label className="text-[10px] uppercase tracking-wider font-bold text-slate-500 ml-1">주인공 (해당 시)</label>
                                                <input type="text" value={formData.protagonist || ''} onChange={e => setFormData({ ...formData, protagonist: e.target.value })}
                                                    className="w-full bg-slate-800 border border-slate-700 rounded-xl px-4 py-3 outline-none focus:ring-2 focus:ring-indigo-500/50 transition-all font-bold"
                                                    placeholder="에르핀, 네르 등" />
                                            </div>
                                        </div>

                                        <div className="grid grid-cols-2 gap-4">
                                            <div className="flex flex-col gap-1.5">
                                                <label className="text-[10px] uppercase tracking-wider font-bold text-slate-500 ml-1">하단 정보 (부제 등)</label>
                                                <input type="text" value={formData.partLabel || ''} onChange={e => setFormData({ ...formData, partLabel: e.target.value })}
                                                    className="w-full bg-slate-800 border border-slate-700 rounded-xl px-4 py-3 outline-none focus:ring-2 focus:ring-indigo-500/50 transition-all font-bold"
                                                    placeholder="예: 1~12화" />
                                            </div>
                                            <div className="flex flex-col gap-1.5">
                                                <label className="text-[10px] uppercase tracking-wider font-bold text-slate-500 ml-1">중요도 (0-2)</label>
                                                <input type="number" value={formData.importance || 0} min="0" max="2" onChange={e => setFormData({ ...formData, importance: Number(e.target.value) })}
                                                    className="w-full bg-slate-800 border border-slate-700 rounded-xl px-4 py-3 outline-none focus:ring-2 focus:ring-indigo-500/50 transition-all font-bold" />
                                            </div>
                                        </div>
                                    </>
                                ) : (
                                    <div className="flex flex-col gap-6">
                                        <div className="flex flex-col gap-1.5 p-4 bg-amber-500/5 border border-amber-500/20 rounded-2xl">
                                            <label className="text-[10px] uppercase tracking-wider font-bold text-amber-500/70 ml-1">{formData.type === 'board' ? '게시판 본문 (지도에 바로 표시)' : '큐레이션 설명 입력 (설명창 노출 내용)'}</label>
                                            <textarea
                                                value={formData.content || ''}
                                                onChange={e => setFormData({ ...formData, content: e.target.value })}
                                                className="w-full h-48 bg-slate-800 border border-slate-700 rounded-xl px-4 py-3 outline-none focus:ring-2 focus:ring-amber-500/30 transition-all text-sm leading-relaxed custom-scrollbar resize-none font-sans"
                                                placeholder="배치 노드들에 대한 설명을 입력하세요..."
                                            />
                                        </div>

                                        {/* Curation Preview - Actual Size Style */}
                                        {formData.type === 'annotation' && <div className="flex flex-col gap-3">
                                            <label className="text-[10px] uppercase tracking-wider font-bold text-slate-500 ml-1">사용자 화면 미리보기 (실제 비율)</label>
                                            <div className="w-full overflow-hidden rounded-3xl bg-slate-950/50 p-6 border border-slate-800 shadow-inner">
                                                <div
                                                    className="w-[650px] max-w-full bg-slate-950/95 border-2 border-amber-500/40 rounded-[30px] p-8 backdrop-blur-3xl mx-auto shadow-2xl relative"
                                                >
                                                    <div className="flex items-center gap-2 mb-4 border-b border-white/5 pb-3">
                                                        <div className="w-2 h-2 rounded-full bg-amber-500 animate-pulse" />
                                                        <span className="text-[10px] font-black text-amber-500 uppercase tracking-[0.3em]">GUIDE NOTE</span>
                                                    </div>
                                                    <div className="text-[20px] lg:text-[26px] text-slate-100 leading-[1.5] font-black italic opacity-100 break-words whitespace-pre-wrap">
                                                        {(() => {
                                                            const content = formData.content || '배치 의도가 기록되지 않았습니다.';
                                                            const urlRegex = /(https?:\/\/[^\s]+)/g;
                                                            const parts = content.split(urlRegex);

                                                            return parts.map((part, i) => {
                                                                if (part.match(urlRegex)) {
                                                                    return (
                                                                        <span key={i} className="text-indigo-400 underline underline-offset-4 decoration-2 decoration-indigo-500/50 break-all">
                                                                            {part}
                                                                        </span>
                                                                    );
                                                                }
                                                                return part;
                                                            });
                                                        })()}
                                                    </div>
                                                    <div className="mt-6 text-[10px] text-center text-amber-500/20 font-black uppercase tracking-[0.4em] border-t border-white/5 pt-4">
                                                        CLICK ANYWHERE TO DISMISS
                                                    </div>
                                                </div>
                                            </div>
                                        </div>}
                                    </div>
                                )}

                                {/* Conditional Fields: MAIN */}
                                {formData.type === 'main' && (
                                    <>

                                        <div className="flex flex-col gap-1.5">
                                            <label className="text-[10px] uppercase tracking-wider font-bold text-slate-500 ml-1">분할 레이아웃 설정</label>
                                            <select value={formData.splitType || 'none'} onChange={e => setFormData({ ...formData, splitType: e.target.value as any })}
                                                className="w-full bg-slate-800 border border-slate-700 rounded-xl px-4 py-3 outline-none focus:ring-2 focus:ring-indigo-500/50 transition-all">
                                                <option value="none">설정 없음 (전체 크기)</option>
                                                <option value="part1">이미지 왼쪽만 표시 (Part 1)</option>
                                                <option value="part2">이미지 오른쪽만 표시 (Part 2)</option>
                                            </select>
                                        </div>
                                    </>
                                )}

                                {/* Conditional Fields: THEME or special story */}
                                {(formData.type === 'theme' || formData.type === 'theme_x' || formData.type === 'theme_now' || isSpecialStoryType(formData.type)) && (
                                    <>
                                        <div className="flex flex-col gap-1.5">
                                            <label className="text-[10px] uppercase tracking-wider font-bold text-slate-500 ml-1">주요 등장인물</label>
                                            <input type="text" value={formData.protagonist || ''} onChange={e => setFormData({ ...formData, protagonist: e.target.value })}
                                                className="w-full bg-slate-800 border border-slate-700 rounded-xl px-4 py-3 outline-none focus:ring-2 focus:ring-indigo-500/50 transition-all"
                                                placeholder="아멜리아, 네르 등" />
                                        </div>
                                        <div className="flex flex-col gap-1.5">
                                            <label className="text-[10px] uppercase tracking-wider font-bold text-slate-500 ml-1">유튜브(PV) 링크</label>
                                            <input type="text" value={formData.youtubeUrl || ''} onChange={e => setFormData({ ...formData, youtubeUrl: e.target.value })}
                                                className="w-full bg-slate-800 border border-slate-700 rounded-xl px-4 py-3 outline-none focus:ring-2 focus:ring-indigo-500/50 transition-all font-mono text-xs"
                                                placeholder="https://youtu.be/..." />
                                        </div>
                                    </>
                                )}

                                {/* Conditional Fields: ETC */}
                                {formData.type === 'etc' && (
                                    <div className="flex flex-col gap-1.5">
                                        <label className="text-[10px] uppercase tracking-wider font-bold text-slate-500 ml-1">유튜브 링크</label>
                                        <input type="text" value={formData.youtubeUrl || ''} onChange={e => setFormData({ ...formData, youtubeUrl: e.target.value })}
                                            className="w-full bg-slate-800 border border-slate-700 rounded-xl px-4 py-3 outline-none focus:ring-2 focus:ring-indigo-500/50 transition-all font-mono text-xs"
                                            placeholder="https://youtu.be/..." />
                                    </div>
                                )}

                                {/* Action Buttons */}
                                <div className="flex gap-3 mt-4">
                                    {editingNodeId && (
                                        <button
                                            onClick={() => {
                                                if (confirm("이 노드를 삭제하시겠습니까? (현재 탭의 배치에서만 삭제되며, 마스터 데이터는 도서관에 유지됩니다)")) {
                                                    const up = nodes.filter(n => n.id !== editingNodeId);
                                                    setNodes(up);
                                                    saveLocal(up, edges);
                                                    setShowForm(false);
                                                    setEditingNodeId(null);
                                                }
                                            }}
                                            className="bg-rose-600/20 hover:bg-rose-600 text-rose-500 hover:text-white border border-rose-500/30 font-bold py-3 px-6 rounded-2xl transition-all flex items-center gap-2"
                                        >
                                            <Trash2 size={18} /> 삭제
                                        </button>
                                    )}
                                    <button onClick={handleSaveNode} className="flex-grow bg-indigo-600 hover:bg-indigo-700 text-white font-bold py-3 rounded-2xl shadow-lg shadow-indigo-500/20 active:scale-95 transition-all">
                                        {editingNodeId ? '수정 사항 저장' : '새 노드 생성'}
                                    </button>
                                </div>
                            </div>
                        </div>
                    </div>
                )
            }

            {/* Memo Modal */}
            {
                showMemo && (
                    <div className="fixed inset-0 bg-black/60 backdrop-blur-sm z-[300] flex items-center justify-center p-4">
                        <div className="bg-slate-900 border border-slate-700 rounded-3xl w-full max-w-lg shadow-2xl overflow-hidden animate-in zoom-in-95 duration-200">
                            <header className="p-5 border-b border-slate-800 flex items-center justify-between bg-slate-800/50">
                                <div className="flex items-center gap-2 text-indigo-400">
                                    <StickyNote size={20} />
                                    <span className="font-bold">메모장</span>
                                </div>
                                <button onClick={() => setShowMemo(false)} className="text-slate-500 hover:text-white transition-colors">
                                    <X size={24} />
                                </button>
                            </header>
                            <div className="p-6">
                                <textarea
                                    value={memoText}
                                    onChange={(e) => setMemoText(e.target.value)}
                                    placeholder="필요한 메모를 작성하세요... (자동 저장됩니다)"
                                    className="w-full h-80 bg-slate-800/50 border border-slate-700 rounded-2xl p-4 text-slate-200 outline-none focus:ring-2 focus:ring-indigo-500/50 transition-all resize-none font-sans text-sm leading-relaxed"
                                />
                                <div className="mt-4 flex justify-end">
                                    <button
                                        onClick={() => setShowMemo(false)}
                                        className="bg-indigo-600 hover:bg-indigo-700 text-white font-bold py-2.5 px-6 rounded-xl transition-all shadow-lg active:scale-95 text-sm"
                                    >
                                        닫기
                                    </button>
                                </div>
                            </div>
                        </div>
                    </div>
                )
            }

            {
                isAdmin && (
                    <div className="fixed bottom-24 right-6 pt-2 z-[60] flex flex-col gap-3 items-end">
                        <button
                            onClick={() => {
                                fetchMasterStories();
                                setMasterSearchQuery(''); // Reset search when opening
                                setShowMasterLibrary(true);
                            }}
                            className="bg-indigo-600 text-white px-6 py-3 rounded-full shadow-xl hover:bg-indigo-700 flex items-center gap-2 font-bold transition-all active:scale-95"
                        >
                            <Library size={20} /> 마스터 불러오기
                        </button>
                        <button
                            onClick={() => (setEditingNodeId(null), setFormData({
                                label: '',
                                type: 'main',
                                image: '',
                                youtubeUrl: '',
                                protagonist: '',
                                importance: 1,
                                splitType: 'none',
                                partLabel: '',
                                content: ''
                            }), setShowForm(true))}
                            className="bg-green-600 text-white px-6 py-3 rounded-full shadow-xl hover:bg-green-700 flex items-center gap-2 font-bold transition-all active:scale-95"
                        >
                            <Plus size={20} /> 새 마스터 생성
                        </button>
                    </div>
                )
            }

            {/* 저장하고 나가기. 진입은 Info 롱프레스라 로그아웃 상태에서는 띄우지 않는다. */}
            {isAdmin && (
                <div className="fixed bottom-6 right-6 z-[60]">
                    <button
                        onClick={toggleAdmin}
                        className="p-2 rounded-lg transition-all bg-indigo-600/20 text-indigo-400 border border-indigo-500/30"
                        title="저장하고 관리자 종료"
                    >
                        <Shield size={14} />
                    </button>
                </div>
            )}
            {showFanGames && <FanGamesModal isAdmin={isAdmin} onClose={() => setShowFanGames(false)} />}
            {/* Developer Update Log Modal */}
            {showUpdateLog && (
                <div className="fixed inset-0 bg-black/80 backdrop-blur-md z-[300] flex items-center justify-center p-4">
                    <div className="bg-slate-900 border border-slate-700 rounded-3xl w-full max-w-2xl shadow-2xl overflow-hidden animate-in zoom-in-95 duration-200 flex flex-col max-h-[85vh]">
                        <header className="p-6 border-b border-slate-800 flex items-center justify-between bg-slate-800/50">
                            <div className="flex items-center gap-3">
                                <div className="p-2.5 bg-lime-500/20 rounded-xl text-lime-500 border border-lime-500/20">
                                    <Lightbulb size={20} />
                                </div>
                                <div>
                                    <h3 className="font-bold text-slate-100 italic tracking-tight">DEVELOPMENT LOG</h3>
                                    <p className="text-[10px] text-slate-500 font-bold uppercase tracking-widest">
                                        Last Updated: {lastUpdateAt ? new Date(lastUpdateAt).toLocaleDateString() : 'N/A'}
                                    </p>
                                </div>
                            </div>
                            <button onClick={() => setShowUpdateLog(false)} className="text-slate-500 hover:text-white transition-colors">
                                <X size={24} />
                            </button>
                        </header>

                        <div className="flex-grow overflow-y-auto min-h-0 p-8 custom-scrollbar">
                            {isAdmin ? (
                                <div className="space-y-4">
                                    <div className="flex items-center gap-2 mb-2 p-3 bg-indigo-500/10 border border-indigo-500/20 rounded-2xl text-indigo-400 text-xs font-bold italic">
                                        <Shield size={14} />
                                        <span>ADMIN EDITOR MODE</span>
                                    </div>
                                    <textarea
                                        value={updateLogContent}
                                        onChange={(e) => setUpdateLogContent(e.target.value)}
                                        className="w-full h-[400px] bg-slate-950/50 border border-slate-800 rounded-2xl p-6 text-sm text-slate-300 outline-none focus:ring-2 focus:ring-lime-500/30 resize-none font-mono leading-relaxed"
                                        placeholder="Write update notes here..."
                                    />
                                </div>
                            ) : (
                                <div className="prose prose-invert max-w-none">
                                    <div className="text-slate-300 leading-relaxed whitespace-pre-wrap text-[15px] font-medium">
                                        {updateLogContent || '업데이트 내역이 아직 없습니다.'}
                                    </div>
                                </div>
                            )}
                        </div>

                        {isAdmin && (
                            <footer className="p-6 bg-slate-900 border-t border-slate-800 flex justify-end gap-3">
                                <button
                                    onClick={() => setShowUpdateLog(false)}
                                    className="px-6 py-3 bg-slate-800 hover:bg-slate-700 text-slate-400 font-black rounded-xl transition-all text-[11px] uppercase tracking-widest border border-slate-700"
                                >
                                    취소
                                </button>
                                <button
                                    onClick={async () => {
                                        setIsSavingUpdate(true);
                                        try {
                                            await api.saveUpdateLog(updateLogContent);
                                            alert("업데이트 로그가 저장되었습니다.");
                                            setLastUpdateAt(new Date().toISOString());
                                            setShowUpdateLog(false);
                                        } catch (err) {
                                            console.error(err);
                                            alert(err instanceof Error ? err.message : "오류 발생");
                                        } finally {
                                            setIsSavingUpdate(false);
                                        }
                                    }}
                                    disabled={isSavingUpdate}
                                    className="px-8 py-3 bg-lime-500 hover:bg-lime-400 text-slate-900 font-black rounded-xl transition-all text-[11px] uppercase tracking-widest shadow-lg shadow-lime-900/20 flex items-center gap-2 active:scale-95 disabled:opacity-50"
                                >
                                    {isSavingUpdate ? (
                                        <div className="w-4 h-4 border-2 border-slate-900 border-t-transparent rounded-full animate-spin" />
                                    ) : (
                                        <Save size={16} />
                                    )}
                                    로그 업데이트 적용
                                </button>
                            </footer>
                        )}
                    </div>
                </div>
            )}
            {/* Info / Intro Modal */}
            {showInfo && (
                <div className="fixed inset-0 z-[300] flex items-center justify-center p-4 bg-black/80 backdrop-blur-md">
                    <div className="bg-slate-900/95 border border-slate-700/50 rounded-3xl max-w-lg w-full relative backdrop-blur-xl shadow-2xl shadow-black/50 animate-in fade-in zoom-in-95 duration-300 max-h-[90vh] flex flex-col overflow-hidden">
                        {/* 헤더 (고정) */}
                        <div className="flex items-center gap-3 px-7 pt-6 pb-4 border-b border-slate-800 shrink-0">
                            <div className="p-2.5 rounded-xl bg-slate-800/80 border border-slate-700 text-slate-400 shrink-0">
                                <Info size={18} />
                            </div>
                            <h2 className="text-xl font-black bg-gradient-to-r from-indigo-400 to-purple-400 bg-clip-text text-transparent">
                                트릭컬 스토리 가이드맵 - Ember
                            </h2>
                            <button
                                onClick={() => { setShowInfo(false); localStorage.setItem('intro_completed', 'true'); }}
                                className="ml-auto shrink-0 text-slate-500 hover:text-white transition-colors"
                            >
                                <X size={22} />
                            </button>
                        </div>

                        {/* 본문 (스크롤) */}
                        <div className="flex-1 overflow-y-auto px-7 py-6 custom-scrollbar">

                        {/* Order Selection Buttons */}
                        <div className="grid grid-cols-1 gap-3 mb-6">
                            <button
                                onClick={() => {
                                    setViewType('release');
                                    localStorage.setItem('intro_completed', 'true');
                                    setShowInfo(false);
                                }}
                                className={`group relative p-5 rounded-2xl border-2 transition-all duration-300 text-left overflow-hidden ${viewType === 'release'
                                    ? 'border-violet-500 bg-violet-500/10 shadow-lg shadow-violet-500/10'
                                    : 'border-slate-700 bg-slate-800/50 hover:border-violet-500/50 hover:bg-violet-500/5'
                                    }`}
                            >
                                <div className="absolute top-0 right-0 w-20 h-20 bg-gradient-to-bl from-violet-500/10 to-transparent rounded-bl-full" />
                                <div className="text-[13px] font-black text-violet-400 mb-2">📅 출시 순서:<br /><span className="text-[11px] font-semibold text-violet-400/70">실제 출시되었던 순서 기록</span></div>
                                <p className="text-[11px] leading-relaxed text-slate-400">
                                    Epid Games에서 업데이트한 콘텐츠의 출시 순서를 기준으로 정리되어 있습니다.
                                </p>
                                {viewType === 'release' && (
                                    <div className="absolute top-3 right-3 w-5 h-5 bg-violet-500 rounded-full flex items-center justify-center">
                                        <span className="text-white text-xs font-bold">✓</span>
                                    </div>
                                )}
                            </button>
                            <button
                                onClick={() => {
                                    setViewType('recommended');
                                    localStorage.setItem('intro_completed', 'true');
                                    setShowInfo(false);
                                }}
                                className={`group relative p-5 rounded-2xl border-2 transition-all duration-300 text-left overflow-hidden ${viewType === 'recommended'
                                    ? 'border-amber-500 bg-amber-500/10 shadow-lg shadow-amber-500/10'
                                    : 'border-slate-700 bg-slate-800/50 hover:border-amber-500/50 hover:bg-amber-500/5'
                                    }`}
                            >
                                <div className="absolute top-0 right-0 w-20 h-20 bg-gradient-to-bl from-amber-500/10 to-transparent rounded-bl-full" />
                                <div className="text-[13px] font-black text-amber-400 mb-2">⭐ 추천 순서:<br /><span className="text-[11px] font-semibold text-amber-400/70">다양한 관점에서 시청 경험 고려</span></div>
                                <p className="text-[11px] leading-relaxed text-slate-400">
                                    가장 많이 유입된 1주년 교주님들의 시청 경험과 새로오신 교주님들을 고려해 순서를 정리했습니다.
                                </p>
                                {viewType === 'recommended' && (
                                    <div className="absolute top-3 right-3 w-5 h-5 bg-amber-500 rounded-full flex items-center justify-center">
                                        <span className="text-white text-xs font-bold">✓</span>
                                    </div>
                                )}
                            </button>
                            <button
                                onClick={() => {
                                    setViewType('elflix');
                                    localStorage.setItem('intro_completed', 'true');
                                    setShowInfo(false);
                                }}
                                className={`group relative p-5 rounded-2xl border-2 transition-all duration-300 text-left overflow-hidden ${viewType === 'elflix'
                                    ? 'border-sky-500 bg-sky-500/10 shadow-lg shadow-sky-500/10'
                                    : 'border-slate-700 bg-slate-800/50 hover:border-sky-500/50 hover:bg-sky-500/5'
                                    }`}
                            >
                                <div className="absolute top-0 right-0 w-20 h-20 bg-gradient-to-bl from-sky-500/10 to-transparent rounded-bl-full" />
                                <div className="text-[13px] font-black text-sky-400 mb-2">🐾 ELFLIX 순서:<br /><span className="text-[11px] font-semibold text-sky-400/70">ELFLIX 정주행 루트</span></div>
                                <p className="text-[11px] leading-relaxed text-slate-400">
                                    ELFLIX의 순서를 그대로 반영하면서도 공식 순서에서 반영하지 않은 메인스토리 전반부/후반부를 나눴습니다.
                                    <br />글로벌 출시 순서로 예상되어 기존 시즌 1 순서와는 차이가 있습니다.
                                </p>
                                {viewType === 'elflix' && (
                                    <div className="absolute top-3 right-3 w-5 h-5 bg-sky-500 rounded-full flex items-center justify-center">
                                        <span className="text-white text-xs font-bold">✓</span>
                                    </div>
                                )}
                            </button>
                        </div>

                        {/* Update Log Button */}
                        <button
                            onClick={() => {
                                setShowInfo(false);
                                localStorage.setItem('intro_completed', 'true');
                                setShowUpdateLog(true);
                                if (hasNewUpdate) {
                                    setHasNewUpdate(false);
                                    localStorage.setItem('last_read_update_at', lastUpdateAt || new Date().toISOString());
                                }
                            }}
                            className={`w-full py-3 rounded-xl border text-sm font-bold transition-all flex items-center justify-center gap-2 mb-3 ${hasNewUpdate
                                ? 'bg-lime-500/20 hover:bg-lime-500/30 border-lime-500/50 text-lime-400'
                                : 'bg-slate-800/50 hover:bg-slate-700 border-slate-700 text-slate-300'
                                }`}
                        >
                            <Bell size={16} className={hasNewUpdate ? 'animate-pulse' : ''} />
                            업데이트 노트 보기
                        </button>

                        {/* Tutorial Button */}
                        <button
                            onClick={() => {
                                setShowInfo(false);
                                localStorage.setItem('intro_completed', 'true');
                                // Collect positions of all tutorial-tagged elements with overlap/clipping resolution
                                setTimeout(() => {
                                    setShowTutorial(true); return; // Use new updateTutorialPositions logic


                                    /* // Step 1: Collect raw positions from DOM
                                    const raw: { key: string; label: string; anchorX: number; anchorY: number; btnBottom: number; btnTop: number; side: 'bottom' | 'top'; estW: number; estH: number }[] = [];
                                    document.querySelectorAll('[data-tutorial]').forEach(el => {
                                        const rect = el.getBoundingClientRect();
                                        const key = el.getAttribute('data-tutorial') || '';
                                        const label = el.getAttribute('data-tutorial-label') || '';
                                        const side: 'bottom' | 'top' = rect.top < vh / 2 ? 'bottom' : 'top';

                                        const lines = label.split('\n');
                                        const maxLineLength = Math.max(...lines.map(l => l.length));
                                        const estW = maxLineLength * 7.5 + 24;
                                        const estH = lines.length * 16 + 12;

                                        raw.push({
                                            key, label,
                                            anchorX: rect.left + rect.width / 2,
                                            anchorY: side === 'bottom' ? rect.bottom : rect.top,
                                            btnBottom: rect.bottom,
                                            btnTop: rect.top,
                                            side, estW, estH
                                        });
                                    }); */




                                }, 350);
                            }}
                            className="w-full py-3 rounded-xl bg-indigo-500/10 hover:bg-indigo-500/20 border border-indigo-500/30 text-indigo-400 text-sm font-bold transition-all flex items-center justify-center gap-2 mb-4"
                        >
                            <HelpCircle size={16} />
                            버튼 가이드 보기
                        </button>

                        {/* Guide Info */}
                        <div className="bg-slate-800/50 rounded-xl p-4 border border-slate-700/50">
                            <p className="text-[11px] leading-relaxed text-slate-400">
                                <b className="text-slate-300">가이드 안내</b><br />
                                • 본 스토리 가이드는 공식 가이드가 아니며, 참고용 자료입니다.<br />
                                • 밝은 하늘색 실선은 다음 스토리를 바로 이어서 보는 순서, 점선은 순서를 조정해도 되는 연결입니다.<br />
                                • 본 사이트는 문제가 발생할 경우 예고 없이 운영이 중단될 수 있으며, 모든 영상 및 이미지의 저작권은 Epid Games에 귀속됩니다.
                            </p>
                        </div>
                        </div>

                        {/* 감사 링크 (고정 푸터). 스크롤 없이 바로 보여야 해서 본문 밖에 둔다.
                            내용이 겹치던 'Special Thanks to' 문단은 여기로 합쳤다. */}
                        <div className="shrink-0 border-t border-slate-800 bg-slate-950/50 px-7 py-5">
                            <p className="text-[10px] font-black uppercase tracking-[0.25em] text-slate-500 mb-3">Special Thanks</p>
                            <div className="grid grid-cols-2 gap-3">
                                <a
                                    href="https://docs.google.com/spreadsheets/d/1xhTjImr4F4adLUUe6ifKkVrnLowTxKEDuTpV1GQonc8/edit?gid=0#gid=0"
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="flex items-center gap-3 p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 hover:bg-emerald-500/20 transition-all group"
                                >
                                    <FileSpreadsheet size={26} className="text-emerald-400 shrink-0 group-hover:scale-110 transition-transform" />
                                    <span className="min-w-0">
                                        <span className="block text-[12px] font-black text-emerald-300 truncate">&apos;망고&apos;님 스프레드시트</span>
                                        <span className="block text-[10px] text-emerald-400/60 truncate">출시 순서 정리</span>
                                    </span>
                                </a>
                                <a
                                    href="https://www.youtube.com/@aerangsu"
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="flex items-center gap-3 p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 hover:bg-rose-500/20 transition-all group"
                                >
                                    <Youtube size={26} className="text-rose-400 shrink-0 group-hover:scale-110 transition-transform" />
                                    <span className="min-w-0">
                                        <span className="block text-[12px] font-black text-rose-300 truncate">&apos;애랑수&apos;님 유튜브</span>
                                        <span className="block text-[10px] text-rose-400/60 truncate">스토리 녹화본</span>
                                    </span>
                                </a>
                            </div>
                        </div>
                    </div>
                </div>
            )}

            {/* Tutorial Overlay */}
            {showTutorial && (
                <div
                    className="fixed inset-0 z-[400] cursor-pointer"
                    onClick={() => setShowTutorial(false)}
                >
                    {/* Dismiss hint */}
                    <div className="absolute bottom-8 left-1/2 -translate-x-1/2 text-slate-400 text-xs font-medium bg-slate-800/80 px-4 py-2 rounded-full border border-slate-700 backdrop-blur-sm animate-pulse">
                        화면을 클릭하면 닫힙니다
                    </div>

                    {/* SVG connector lines from buttons to tooltips */}
                    <svg className="absolute inset-0 w-full h-full pointer-events-none" style={{ zIndex: 1 }}>
                        {tutorialPositions.map((item, idx) => {
                            const tooltipCenterY = item.y + item.estH / 2; // center of tooltip
                            return (
                                <line
                                    key={`line-${item.key}`}
                                    x1={item.anchorX}
                                    y1={item.anchorY}
                                    x2={item.x}
                                    y2={tooltipCenterY}
                                    stroke="rgba(99,102,241,0.6)"
                                    strokeWidth="1.5"
                                    strokeDasharray="4,3"
                                    style={{ animation: `tutorialFadeIn 0.4s ease-out ${idx * 0.06}s both` }}
                                />
                            );
                        })}
                    </svg>

                    {/* Anchor dots on buttons */}
                    {tutorialPositions.map((item, idx) => (
                        <div
                            key={`dot-${item.key}`}
                            className="absolute pointer-events-none"
                            style={{
                                left: item.anchorX,
                                top: item.anchorY,
                                transform: 'translate(-50%, -50%)',
                                width: 8,
                                height: 8,
                                borderRadius: '50%',
                                background: 'rgba(99,102,241,0.9)',
                                boxShadow: '0 0 8px rgba(99,102,241,0.6)',
                                animation: `tutorialFadeIn 0.4s ease-out ${idx * 0.06}s both`,
                                zIndex: 2
                            }}
                        />
                    ))}

                    {/* Tooltip labels */}
                    {tutorialPositions.map((item, idx) => (
                        <div
                            key={item.key}
                            className="absolute pointer-events-none"
                            style={{
                                left: item.x,
                                top: item.y,
                                transform: 'translate(-50%, 0)',
                                animation: `tutorialFadeIn 0.4s ease-out ${idx * 0.06}s both`,
                                zIndex: 3
                            }}
                        >
                            <div className="bg-indigo-500/90 backdrop-blur-md text-white text-[11px] font-bold px-3 py-1.5 rounded-lg shadow-lg shadow-indigo-500/30 whitespace-pre text-center">
                                {item.label}
                            </div>
                        </div>
                    ))}
                </div>
            )}

            <style>{`
                @keyframes tutorialFadeIn {
                    from { opacity: 0; }
                    to { opacity: 1; }
                }
            `}</style>
        </div >
    );
}

export default function StoryCanvas(props: { onToggleView: () => void, isMobileView: boolean }) {
    return (
        <ReactFlowProvider>
            <StoryCanvasInner {...props} />
        </ReactFlowProvider>
    );
}
