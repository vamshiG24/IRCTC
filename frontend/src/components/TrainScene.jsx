import { Component, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { Canvas, useFrame } from '@react-three/fiber';
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { Pause, Play } from 'lucide-react';

// A box with rounded corners. Frees its graphics memory when it is removed.
function Box({ size = [1, 1, 1], color, radius = 0.08, ...props }) {
  // Builds the shape again only when its size changes.
  const geometry = useMemo(
    () => new RoundedBoxGeometry(...size, 2, radius),
    [size[0], size[1], size[2], radius],
  );

  // Frees graphics memory when the shape is no longer used.
  useEffect(() => () => geometry.dispose(), [geometry]);
  return (
    <mesh geometry={geometry} castShadow receiveShadow {...props}>
      <meshStandardMaterial color={color} roughness={0.65} />
    </mesh>
  );
}

// A simple tree.
function Tree({ x, z, scale = 1, color = '#286252' }) {
  return (
    <group position={[x, 0.3, z]} scale={scale}>
      <mesh position={[0, 0.55, 0]} castShadow>
        <cylinderGeometry args={[0.09, 0.12, 1.1, 7]} />
        <meshStandardMaterial color="#96785a" />
      </mesh>
      {[0, 1, 2].map((part) => (
        <mesh key={part} position={[0, 1 + part * 0.38, 0]} castShadow>
          <coneGeometry args={[0.65 - part * 0.14, 1.15, 7]} />
          <meshStandardMaterial color={color} roughness={0.9} />
        </mesh>
      ))}
    </group>
  );
}

// One carriage, or the engine.
function Carriage({ engine = false, ...props }) {
  return (
    <group {...props}>
      <Box
        size={[1.85, 0.85, 0.92]}
        position={[0, 0.66, 0]}
        color={engine ? '#f96b1b' : '#f4f7fc'}
        radius={0.16}
      />
      <Box size={[1.82, 0.14, 0.95]} position={[0, 0.29, 0]} color="#0b2559" radius={0.04} />
      <Box
        size={[1.72, 0.14, 0.88]}
        position={[0, 1.11, 0]}
        color={engine ? '#071a3d' : '#163f8c'}
        radius={0.05}
      />
      {[-1, 1].map((side) => (
        <group key={side} position={[0, 0, side * 0.47]}>
          <mesh position={[0, 0.53, 0]}>
            <boxGeometry args={[1.73, 0.08, 0.015]} />
            <meshStandardMaterial color={engine ? '#ffffff' : '#f96b1b'} />
          </mesh>
          {[-0.57, -0.12, 0.33].map((x) => (
            <Box
              key={x}
              size={[0.31, 0.3, 0.035]}
              position={[x, 0.85, 0]}
              color="#071a3d"
              radius={0.04}
            />
          ))}
          <Box
            size={[0.14, 0.57, 0.025]}
            position={[0.69, 0.71, 0]}
            color={engine ? '#d14e0a' : '#255bb3'}
            radius={0.015}
          />
          {[-0.58, 0.58].map((x) => (
            <mesh key={x} position={[x, 0.19, 0]} rotation={[Math.PI / 2, 0, 0]} castShadow>
              <cylinderGeometry args={[0.2, 0.2, 0.13, 12]} />
              <meshStandardMaterial color="#12213d" />
            </mesh>
          ))}
        </group>
      ))}
      {engine && (
        <>
          <Box size={[0.06, 0.28, 0.65]} position={[0.93, 0.87, 0]} color="#0b2559" radius={0.02} />
          {[-0.27, 0.27].map((z) => (
            <mesh key={z} position={[0.96, 0.5, z]} rotation={[0, Math.PI / 2, 0]}>
              <cylinderGeometry args={[0.065, 0.065, 0.025, 12]} />
              <meshStandardMaterial color="#fff3d1" emissive="#f96b1b" emissiveIntensity={1.2} />
            </mesh>
          ))}
        </>
      )}
    </group>
  );
}

// Moves the train around the oval track. It stands still for people who prefer less motion.
function MovingTrain({ reduced }) {
  const train = useRef([]);
  const progress = useRef(0);

  // The oval path that the train follows.
  const path = useMemo(
    () =>
      new THREE.CatmullRomCurve3(
        Array.from({ length: 100 }, (_, i) => {
          const a = (i / 100) * Math.PI * 2;
          return new THREE.Vector3(6.75 * Math.cos(a), 0.26, 3.65 * Math.sin(a));
        }),
        true,
      ),
    [],
  );

  // The gap between carriages, as a fraction of the whole track.
  const spacing = useMemo(() => 2.08 / path.getLength(), [path]);
  // Runs before every frame. Each carriage follows the one in front at a fixed distance.
  useFrame((_, delta) => {
    if (!reduced) progress.current += Math.min(delta, 0.05) * 0.012;
    for (let i = 0; i < 3; i++) {
      const point = (((0.12 + progress.current - i * spacing) % 1) + 1) % 1;
      const car = train.current[i];
      if (!car) continue;
      car.position.copy(path.getPointAt(point));
      const tangent = path.getTangentAt(point);
      car.rotation.y = -Math.atan2(tangent.z, tangent.x);
    }
  });
  return (
    <>
      {[0, 1, 2].map((i) => (
        <group
          ref={(el) => {
            train.current[i] = el;
          }}
          key={i}
        >
          <Carriage engine={i === 0} />
        </group>
      ))}
    </>
  );
}

// The two rails and the sleepers.
function Rails() {
  // Two rails, one on each side of the path.
  const curves = useMemo(
    () =>
      [-0.34, 0.34].map(
        (offset) =>
          new THREE.CatmullRomCurve3(
            Array.from({ length: 100 }, (_, i) => {
              const a = (i / 100) * Math.PI * 2;
              return new THREE.Vector3(
                (6.75 + offset) * Math.cos(a),
                0.31,
                (3.65 + offset) * Math.sin(a),
              );
            }),
            true,
          ),
      ),
    [],
  );

  return (
    <>
      {curves.map((curve, i) => (
        <mesh key={i} castShadow>
          <tubeGeometry args={[curve, 120, 0.034, 5, true]} />
          <meshStandardMaterial color="#728278" metalness={0.6} roughness={0.5} />
        </mesh>
      ))}
      {Array.from({ length: 72 }, (_, i) => {
        const a = (i / 72) * Math.PI * 2;
        return (
          <mesh
            key={i}
            position={[6.75 * Math.cos(a), 0.25, 3.65 * Math.sin(a)]}
            rotation={[0, -Math.atan2(6.75 * Math.sin(a), 3.65 * Math.cos(a)), 0]}
            receiveShadow
          >
            <boxGeometry args={[1.02, 0.08, 0.15]} />
            <meshStandardMaterial color="#b79b76" />
          </mesh>
        );
      })}
    </>
  );
}

// The small station building.
function Station() {
  return (
    <group position={[-0.3, 0.35, -1.3]} rotation={[0, -0.2, 0]}>
      <Box size={[3.2, 0.16, 1.6]} position={[0, 0, 0]} color="#e7d1a6" />
      <Box size={[1.7, 1.25, 0.9]} position={[-0.2, 0.68, -0.1]} color="#f4e4bb" />
      <mesh position={[-0.2, 1.45, -0.1]} rotation={[0, Math.PI / 4, 0]} castShadow>
        <coneGeometry args={[1.32, 0.6, 4]} />
        <meshStandardMaterial color="#ba7856" />
      </mesh>
      <Box size={[0.28, 0.67, 0.035]} position={[-0.1, 0.49, 0.37]} color="#37635b" radius={0.1} />
      {[-0.69, 0.39].map((x) => (
        <Box
          key={x}
          size={[0.24, 0.33, 0.04]}
          position={[x, 0.8, 0.37]}
          color="#6c9c91"
          radius={0.025}
        />
      ))}
      <Box size={[1.05, 0.07, 0.8]} position={[1.1, 1, 0]} color="#0b2559" />
      {[0.72, 1.48].map((x) => (
        <mesh key={x} position={[x, 0.52, 0.28]}>
          <cylinderGeometry args={[0.035, 0.035, 0.95, 6]} />
          <meshStandardMaterial color="#2e528f" />
        </mesh>
      ))}
      <group position={[-2.1, 0, 0.1]}>
        <Box size={[0.08, 1.05, 0.08]} position={[0, 0.5, 0]} color="#3a4c6b" />
        <Box size={[0.85, 0.3, 0.12]} position={[0, 1, 0]} color="#f96b1b" />
      </group>
    </group>
  );
}

// The whole island, which turns slightly with the mouse.
function World({ reduced }) {
  const world = useRef();
  // Runs before every frame and turns the island slowly towards the mouse.
  useFrame(({ pointer }) => {
    if (!world.current || reduced) return;
    world.current.rotation.y = THREE.MathUtils.lerp(
      world.current.rotation.y,
      pointer.x * 0.1 - 0.2,
      0.025,
    );
  });
  return (
    <group ref={world} rotation={[0, -0.2, 0]}>
      <mesh position={[0, -0.24, 0]} scale={[1, 1, 0.69]} receiveShadow castShadow>
        <cylinderGeometry args={[8.05, 7.6, 0.65, 64]} />
        <meshStandardMaterial color="#acc6a0" roughness={1} />
      </mesh>
      <mesh position={[0, -0.78, 0]} scale={[1, 1, 0.69]} receiveShadow castShadow>
        <cylinderGeometry args={[7.65, 6.8, 0.62, 64]} />
        <meshStandardMaterial color="#cfb68a" roughness={1} />
      </mesh>
      <mesh position={[0, -1.25, 0]} scale={[1, 1, 0.69]} castShadow>
        <cylinderGeometry args={[6.8, 5.5, 0.45, 48]} />
        <meshStandardMaterial color="#b8996c" roughness={1} />
      </mesh>
      <mesh position={[-3.4, 0.34, -0.85]} scale={[2.6, 1.7, 1.9]} castShadow receiveShadow>
        <sphereGeometry args={[1, 18, 14]} />
        <meshStandardMaterial color="#6f9876" roughness={1} />
      </mesh>
      <mesh position={[-3.8, 0.4, -2.2]} scale={[1.55, 1.1, 1.3]} castShadow>
        <sphereGeometry args={[1, 16, 12]} />
        <meshStandardMaterial color="#8fac86" roughness={1} />
      </mesh>
      <mesh
        position={[2.7, 0.14, 0.3]}
        rotation={[-Math.PI / 2, 0, -0.3]}
        scale={[1.5, 0.6, 1]}
        receiveShadow
      >
        <circleGeometry args={[1.25, 40]} />
        <meshStandardMaterial color="#83babb" roughness={0.2} metalness={0.1} />
      </mesh>
      <Rails />
      <Station />
      <MovingTrain reduced={reduced} />
      {[
        [3.8, -2.1, 1],
        [4.9, -1.1, 0.8],
        [3.2, -2.9, 0.8],
        [-1.3, 2.1, 0.65],
        [-3.6, 1.7, 0.9],
        [-5.1, 0.8, 0.8],
        [-4.7, -1.2, 0.8],
        [1.5, -2.6, 0.65],
      ].map(([x, z, scale], i) => (
        <Tree key={i} x={x} z={z} scale={scale} color={i % 2 ? '#3a7964' : '#235b50'} />
      ))}
      {[
        [4, 1.5],
        [4.8, 0.7],
        [-2.5, 2.5],
        [-1.9, 2.4],
      ].map(([x, z], i) => (
        <mesh key={i} position={[x, 0.3, z]} scale={[0.4, 0.25, 0.3]} castShadow>
          <dodecahedronGeometry args={[1, 0]} />
          <meshStandardMaterial color={i % 2 ? '#c8c5a6' : '#e3d4b6'} />
        </mesh>
      ))}
      <mesh position={[-3.5, 5.4, -4]}>
        <sphereGeometry args={[1.05, 32, 24]} />
        <meshStandardMaterial color="#efb276" roughness={1} />
      </mesh>
      {[
        [-5, 4, -1],
        [3, 4.7, -3],
        [5.5, 3, 1],
      ].map(([x, y, z], i) => (
        <group key={i} position={[x, y, z]}>
          {[
            [-0.45, 0, 0],
            [0, 0.16, 0],
            [0.45, 0, 0],
          ].map((p, j) => (
            <mesh key={j} position={p} scale={[0.75, 0.42, 0.44]}>
              <sphereGeometry args={[0.7, 16, 12]} />
              <meshStandardMaterial color="#fffdf4" roughness={1} />
            </mesh>
          ))}
        </group>
      ))}
    </group>
  );
}

// A flat picture shown while 3D is loading or not supported.
function Poster() {
  return (
    <svg
      className="scene-poster"
      viewBox="0 0 700 480"
      role="img"
      aria-label="An illustrated train travelling through a green island landscape"
    >
      <ellipse cx="360" cy="395" rx="230" ry="25" fill="#d8ddcf" opacity=".4" />
      <path d="M110 260L355 145 600 265 355 400Z" fill="#b79f79" />
      <path d="M110 230L355 115 600 235 355 370v30L110 260Z" fill="#cbb68c" />
      <path d="M110 230L355 115 600 235 355 370Z" fill="#abc29a" />
      <ellipse
        cx="356"
        cy="237"
        rx="188"
        ry="77"
        fill="none"
        stroke="#4f685b"
        strokeWidth="9"
        transform="rotate(4 356 237)"
      />
      <path d="M214 206q17-122 100-44l40 60Z" fill="#739977" />
      <circle cx="495" cy="99" r="44" fill="#efb276" />
      {[215, 265, 465, 505].map((x, i) => (
        <g key={x} transform={`translate(${x} ${160 + (i % 2) * 60})`}>
          <path d="M0 70V95" stroke="#8a7156" strokeWidth="5" />
          <path d="M-22 70L0 0 22 70Z" fill="#245f50" />
        </g>
      ))}
      <g transform="translate(351 258) rotate(8)">
        <path d="M-4-18h142v46H-4Z" fill="#24554b" />
        {[0, 49, 98].map((x, i) => (
          <g key={x} transform={`translate(${x} 0)`}>
            <rect
              x="0"
              y="-25"
              width="44"
              height="42"
              rx="8"
              fill={i === 2 ? '#e89565' : '#f7f0d6'}
            />
            <path d="M5-19h32v12H5Z" fill="#3e6d64" />
            <circle cx="9" cy="21" r="6" fill="#233f39" />
            <circle cx="35" cy="21" r="6" fill="#233f39" />
          </g>
        ))}
      </g>
    </svg>
  );
}

// Shows the flat picture if 3D fails.
class SceneBoundary extends Component {
  state = { failed: false };
  // React calls this after a crash.
  static getDerivedStateFromError() {
    return { failed: true };
  }
  // Shows the picture after a crash, otherwise the 3D scene.
  render() {
    return this.state.failed ? <Poster /> : this.props.children;
  }
}

// The 3D scene. It pauses when it is off screen, to save battery.
export default function TrainScene() {
  const container = useRef(null);
  const [visible, setVisible] = useState(true);
  const [paused, setPaused] = useState(false);

  const [reduced, setReduced] = useState(
    () => window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  );

  // Watches the "reduce motion" setting and whether the scene is on screen.
  useEffect(() => {
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    // Follows changes to the "reduce motion" setting.
    const update = () => setReduced(media.matches);
    media.addEventListener('change', update);
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting));
    observer.observe(container.current);
    return () => {
      media.removeEventListener('change', update);
      observer.disconnect();
    };
  }, []);
  return (
    <div
      ref={container}
      className="train-scene"
      role="group"
      aria-label="Interactive 3D miniature railway with a moving train, hills, trees and a station"
    >
      <SceneBoundary>
        <Suspense fallback={<Poster />}>
          <Canvas
            camera={{ position: [13, 11, 15], fov: 38, near: 0.1, far: 100 }}
            dpr={[1, 1.5]}
            shadows={{ type: THREE.PCFShadowMap }}
            frameloop={visible && !reduced && !paused ? 'always' : 'demand'}
            gl={{ antialias: true, alpha: true, powerPreference: 'low-power' }}
            fallback={<Poster />}
          >
            <ambientLight intensity={1.5} />
            <hemisphereLight args={['#fff8e4', '#789c88', 1.4]} />
            <directionalLight
              position={[-6, 12, 8]}
              intensity={3.2}
              castShadow
              shadow-mapSize={[1024, 1024]}
              shadow-camera-left={-12}
              shadow-camera-right={12}
              shadow-camera-top={12}
              shadow-camera-bottom={-12}
              shadow-bias={-0.001}
            />
            <directionalLight position={[8, 5, -7]} intensity={1.2} color="#e4f0dc" />
            <World reduced={reduced || paused} />
          </Canvas>
        </Suspense>
      </SceneBoundary>
      <button
        className="scene-toggle"
        aria-label={
          reduced
            ? 'Animation disabled for reduced motion'
            : paused
              ? 'Play train animation'
              : 'Pause train animation'
        }
        aria-pressed={paused}
        disabled={reduced}
        onClick={() => setPaused((value) => !value)}
      >
        {paused || reduced ? <Play size={11} /> : <Pause size={11} />}
        <span>{reduced ? 'Still view' : paused ? 'Play scene' : 'Pause scene'}</span>
      </button>
    </div>
  );
}
